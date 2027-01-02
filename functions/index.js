const functions = require('firebase-functions');
const admin = require('firebase-admin');
const crypto = require('crypto');
const { Resend } = require('resend');

// Import HTML Email Templates
const getMessageEmailHtml = require('./templates/messageTemplate');
const getTopMatchEmailHtml = require('./templates/topMatchTemplate');
const getRadiusEventEmailHtml = require('./templates/radiusEventTemplate');
const getVerificationEmailHtml = require('./templates/verificationTemplate');
const getPasswordResetEmailHtml = require('./templates/passwordResetTemplate');
const getSignInEmailHtml = require('./templates/signInTemplate');
const getMediationOrganizerReminderEmailHtml = require('./templates/mediationReminderOrganizerTemplate');
const getMediationFeedbackEmailHtml = require('./templates/mediationFeedbackTemplate');
const getPlatformFeedbackEmailHtml = require('./templates/platformFeedbackTemplate');
const getNrwAprilCountdownEmailHtml = require('./templates/nrwAprilCountdownTemplate');

admin.initializeApp();

// Admin Email Configuration & Helper
const ADMIN_EMAILS = ['info@gigconnact.de', 'gigconnact@gmail.com', 'vibulan22@gmail.com'];

function isAdminEmail(email) {
    if (!email) return false;
    if (Array.isArray(email)) {
        return email.some(e => isAdminEmail(e));
    }
    if (typeof email !== 'string') return false;
    const clean = email.trim().toLowerCase();
    return ADMIN_EMAILS.some(adminEmail => clean === adminEmail.toLowerCase()) ||
           clean.includes('gigconnact@gmail.com') ||
           clean.includes('info@gigconnact.de');
}

// Helper: HTML-E-Mail sauber in lesbaren Chat-Text umwandeln
function htmlToReadableChatText(subject, html) {
    const raw = String(html || '')
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<head[\s\S]*?<\/head>/gi, '')
        .replace(/<title[\s\S]*?<\/title>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div|h1|h2|h3|h4|li|tr)>/gi, '\n')
        .replace(/<\/td>/gi, ' ')
        .replace(/<li[^>]*>/gi, '• ')
        .replace(/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, label) => {
            const cleanLbl = String(label || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
            if (!href || href.startsWith('mailto:') || href.startsWith('tel:')) return cleanLbl || href;
            if (!cleanLbl) return '';
            return `${cleanLbl} (${href})`;
        })
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#039;/gi, "'")
        .replace(/&euro;/gi, '€')
        .replace(/&copy;/gi, '©')
        .replace(/&bull;/gi, '•')
        .replace(/&middot;/gi, '·')
        .replace(/&ndash;/gi, '–')
        .replace(/&mdash;/gi, '—')
        .replace(/&hellip;/gi, '…')
        .replace(/&rarr;/gi, '→')
        .replace(/&rsaquo;/gi, '›');

    const lines = raw
        .split('\n')
        .map(line => line.replace(/[ \t]+/g, ' ').trim())
        .filter(line => {
            const lower = line.toLowerCase();
            if (lower.startsWith('© 202') || lower.includes('alle rechte vorbehalten')) return false;
            if (/^gigconnact\s*[·•–-]\s*deine kontakte für live-musik und events$/i.test(line)) return false;
            return true;
        });

    const cleanHtml = lines
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

    const cleanSubject = String(subject || '').trim();
    if (cleanSubject && !cleanHtml.startsWith(cleanSubject)) {
        return `${cleanSubject}\n\n${cleanHtml}`;
    }
    return cleanHtml || cleanSubject;
}

// Helper: Jede ausgehende GigConnAct-Mail automatisch als Nachricht im GigConnAct-Chat des Nutzers spiegeln
async function mirrorEmailToUserChat({ to, subject, html, eventId = null, musicianId = null }) {
    try {
        // Schutz gegen Endlosschleifen: Niemals Chat-Benachrichtigungs-Mails erneut in den Chat spiegeln!
        const subLower = String(subject || '').toLowerCase();
        if (subLower.startsWith('neue nachricht von') || subLower.includes('[antwort im nachrichten-chat]')) {
            return;
        }

        const recipients = (Array.isArray(to) ? to : [to])
            .map(r => String(r || '').trim().toLowerCase())
            .filter(r => r && r.includes('@') && r !== 'info@gigconnact.de');

        if (recipients.length === 0) return;

        const db = admin.firestore();
        const now = new Date().toISOString();
        const chatText = htmlToReadableChatText(subject, html);
        if (!chatText) return;

        for (const email of recipients) {
            let uid = null;
            let userProfileId = null;

            const userSnap = await db.collection('users').where('email', '==', email).limit(1).get();
            if (!userSnap.empty) {
                uid = userSnap.docs[0].id;
                userProfileId = userSnap.docs[0].data().profileId || null;
            } else {
                try {
                    const authUser = await admin.auth().getUserByEmail(email);
                    if (authUser && authUser.uid) {
                        uid = authUser.uid;
                    }
                } catch (e) {}
            }

            if (!uid) continue;

            const chatId = `chat_gigconnact_${uid}`;
            const chatRef = db.collection('chats').doc(chatId);
            const chatDoc = await chatRef.get();
            const newMsg = {
                senderId: 'gigconnact-official',
                text: chatText,
                subject: String(subject || ''),
                timestamp: now,
                ...(eventId ? { eventId: String(eventId) } : {}),
                ...(musicianId ? { musicianId: String(musicianId) } : {})
            };

            const partsSet = new Set(['gigconnact-official', uid]);
            if (userProfileId) partsSet.add(userProfileId);

            if (chatDoc.exists) {
                const existing = chatDoc.data();
                const existingMsgs = Array.isArray(existing.messages) ? existing.messages : [];
                const nowMs = Date.now();
                const isDuplicate = existingMsgs.slice(-5).some(m => {
                    if (!m || m.senderId !== 'gigconnact-official') return false;
                    const sameExactText = String(m.text || '').trim() === String(newMsg.text || '').trim();
                    if (!sameExactText) return false;
                    const mTime = m.timestamp ? new Date(m.timestamp).getTime() : 0;
                    return Math.abs(nowMs - mTime) < 2 * 60 * 1000;
                });
                if (isDuplicate) continue;
                const existingParts = Array.isArray(existing.participants) ? existing.participants : [];
                existingParts.forEach(p => partsSet.add(p));
                const updatedMsgs = [...existingMsgs, newMsg].slice(-100);
                await chatRef.update({
                    participants: Array.from(partsSet),
                    messages: updatedMsgs,
                    isGigConnActOfficial: true,
                    partnerName: 'GigConnAct',
                    updatedAt: now
                });
            } else {
                await chatRef.set({
                    id: chatId,
                    participants: Array.from(partsSet),
                    messages: [newMsg],
                    isGigConnActOfficial: true,
                    partnerName: 'GigConnAct',
                    initiatorId: 'gigconnact-official',
                    createdAt: now,
                    updatedAt: now
                });
            }
        }
    } catch (mirrorErr) {
        console.warn('mirrorEmailToUserChat warning:', mirrorErr.message);
    }
}

// ============================================================================
// E-MAIL-PRÄFERENZEN & 1-KLICK-ABMELDUNG (RFC 8058 / DSGVO / UWG)
// Kategorien:
//   - 'transactional' (Standard): Auth, Zahlungen, Buchungen, Kontolöschung -> immer erlaubt
//   - 'matches': Tägliche Top-Ergebnisse & Umkreis-Alerts
//   - 'marketing': Aktionen, NRW-Countdown, Feedback-Bitten, Newsletter
//   - 'reminders': Chat-Benachrichtigungen & Erinnerungen zu offenen Anfragen
// ============================================================================
const OPTIONAL_EMAIL_CATEGORIES = ['matches', 'marketing', 'reminders'];
const UNSUBSCRIBE_ENDPOINT_BASE = 'https://europe-west3-gigconnact.cloudfunctions.net/unsubscribeEmailHttp';

function getUnsubscribeHmacSecret() {
    return process.env.UNSUBSCRIBE_SECRET || process.env.RESEND_API_KEY || 'gigconnact-unsub-hmac-v1';
}

function normalizeEmailAddress(email) {
    return String(email || '').trim().toLowerCase();
}

function createUnsubscribeToken(email, category = 'all') {
    const cleanEmail = normalizeEmailAddress(email);
    const cleanCat = String(category || 'all').trim().toLowerCase();
    return crypto
        .createHmac('sha256', getUnsubscribeHmacSecret())
        .update(`${cleanEmail}|${cleanCat}`)
        .digest('hex')
        .slice(0, 32);
}

function verifyUnsubscribeToken(email, category, token) {
    if (!email || !token) return false;
    const expected = createUnsubscribeToken(email, category);
    const provided = String(token).trim().toLowerCase();
    if (expected.length !== provided.length) return false;
    try {
        return crypto.timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(provided, 'utf8'));
    } catch (e) {
        return false;
    }
}

function buildUnsubscribeUrl(email, category = 'all') {
    const cleanEmail = normalizeEmailAddress(email);
    const cleanCat = String(category || 'all').trim().toLowerCase();
    const sig = createUnsubscribeToken(cleanEmail, cleanCat);
    return `${UNSUBSCRIBE_ENDPOINT_BASE}?email=${encodeURIComponent(cleanEmail)}&cat=${encodeURIComponent(cleanCat)}&sig=${encodeURIComponent(sig)}`;
}

async function getEmailPreferencesForAddress(email) {
    const defaults = { matches: true, marketing: true, reminders: true, unsubscribedAll: false };
    const cleanEmail = normalizeEmailAddress(email);
    if (!cleanEmail || !cleanEmail.includes('@')) return defaults;

    try {
        const db = admin.firestore();
        const unsubDoc = await db.collection('emailUnsubscribes').doc(cleanEmail).get();
        if (unsubDoc.exists) {
            const d = unsubDoc.data() || {};
            if (d.unsubscribedAll === true) {
                return { matches: false, marketing: false, reminders: false, unsubscribedAll: true };
            }
            return {
                matches: d.matches !== false,
                marketing: d.marketing !== false,
                reminders: d.reminders !== false,
                unsubscribedAll: d.matches === false && d.marketing === false && d.reminders === false
            };
        }

        const userSnap = await db.collection('users').where('email', '==', cleanEmail).limit(1).get();
        if (!userSnap.empty) {
            const u = userSnap.docs[0].data() || {};
            if (u.unsubscribed === true) {
                return { matches: false, marketing: false, reminders: false, unsubscribedAll: true };
            }
            if (u.emailPreferences && typeof u.emailPreferences === 'object') {
                const p = u.emailPreferences;
                return {
                    matches: p.matches !== false,
                    marketing: p.marketing !== false,
                    reminders: p.reminders !== false,
                    unsubscribedAll: p.matches === false && p.marketing === false && p.reminders === false
                };
            }
        }
    } catch (prefErr) {
        console.warn('[emailPreferences] Lookup warning for', cleanEmail, prefErr.message);
    }
    return defaults;
}

async function isEmailAllowedForCategory(email, category) {
    if (!category || category === 'transactional') return true;
    if (isAdminEmail(email)) return true;
    if (!OPTIONAL_EMAIL_CATEGORIES.includes(category)) return true;
    const prefs = await getEmailPreferencesForAddress(email);
    if (prefs.unsubscribedAll) return false;
    return prefs[category] !== false;
}

function getCategoryLabelGerman(category) {
    if (category === 'matches') return 'Matching- & Umkreis-Updates';
    if (category === 'marketing') return 'Aktionen, Neuigkeiten & Feedback-Mails';
    if (category === 'reminders') return 'Chat- & Erinnerungs-Mails';
    return 'optionale E-Mails';
}

function appendUnsubscribeFooter(html, email, category) {
    if (!html || !category || category === 'transactional') return html;
    if (String(html).includes('data-gigconnact-unsub="true"') || String(html).includes('unsubscribeEmailHttp')) {
        return html;
    }

    const catUrl = buildUnsubscribeUrl(email, category);
    const allUrl = buildUnsubscribeUrl(email, 'all');
    const settingsUrl = 'https://www.gigconnact.de/#/settings';
    const catLabel = getCategoryLabelGerman(category);

    const footerBlock = `
        <div data-gigconnact-unsub="true" style="max-width: 600px; margin: 14px auto 0; padding: 12px 16px; text-align: center; font-family: Arial, sans-serif; font-size: 11.5px; line-height: 1.6; color: #94a3b8; border-top: 1px solid #e2e8f0;">
            <div>
                Du möchtest keine <strong>${catLabel}</strong> mehr erhalten?
                <a href="${catUrl}" style="color: #7c3aed; text-decoration: underline;">Mit 1 Klick abbestellen</a>
                &nbsp;·&nbsp;
                <a href="${allUrl}" style="color: #64748b; text-decoration: underline;">Alle optionalen Mails abbestellen</a>
                &nbsp;·&nbsp;
                <a href="${settingsUrl}" style="color: #64748b; text-decoration: underline;">E-Mail-Einstellungen</a>
            </div>
        </div>
    `;

    const strHtml = String(html);
    if (/<\/body>/i.test(strHtml)) {
        return strHtml.replace(/<\/body>/i, `${footerBlock}</body>`);
    }
    return `${strHtml}${footerBlock}`;
}

// Helper to send email via Resend (+ automatische Spiegelung in den Nachrichten-Tab des Nutzers)
async function sendEmail({ to, subject, html, headers = {}, skipMirror = false, category = 'transactional', throwOnError = false, eventId = null, musicianId = null }) {
    try {
        if (!to) {
            console.warn("sendEmail: No recipient specified.");
            return;
        }

        // Hard Guardrail: Never send automated match, digest, or radius emails to admin addresses
        const rawRecipients = Array.isArray(to) ? to : [to];
        const hasAdminRecipient = rawRecipients.some(r => isAdminEmail(r));

        if (hasAdminRecipient) {
            const sub = String(subject || '').toLowerCase();
            const isAutomatedDigestOrMatch = 
                sub.includes('top-match') ||
                sub.includes('top match') ||
                sub.includes('top-ergebnis') ||
                sub.includes('top ergebnis') ||
                sub.includes('umgebung') ||
                sub.includes('neues event in deiner') ||
                sub.includes('vorschlag') ||
                sub.includes('vorschläge') ||
                sub.includes('matches auf gigconnact') ||
                sub.includes('ergebnisse auf gigconnact');

            if (isAutomatedDigestOrMatch) {
                console.log(`[GUARD] Blocked automated match/digest email to admin recipient (${rawRecipients.join(', ')}): "${subject}"`);
                return;
            }
        }

        // Opt-out Check für alle nicht-transaktionalen Kategorien (matches, marketing, reminders)
        let allowedRecipients = rawRecipients;
        if (category && category !== 'transactional') {
            const checks = await Promise.all(
                rawRecipients.map(async (r) => ({
                    recipient: r,
                    allowed: await isEmailAllowedForCategory(r, category)
                }))
            );
            allowedRecipients = checks.filter(c => c.allowed).map(c => c.recipient);
            if (allowedRecipients.length === 0) {
                console.log(`[OPT-OUT] Skipped "${category}" email to (${rawRecipients.join(', ')}): "${subject}"`);
                return;
            }
        }

        const apiKey = process.env.RESEND_API_KEY;
        if (!apiKey) {
            console.error("Resend API Key is not set in process.env.RESEND_API_KEY");
            if (throwOnError) throw new Error('E-Mail-Dienst ist serverseitig nicht konfiguriert.');
            return;
        }

        const primaryRecipient = allowedRecipients[0];
        let finalHtml = html;
        const finalHeaders = { ...(headers || {}) };

        if (category && category !== 'transactional' && primaryRecipient) {
            const unsubUrl = buildUnsubscribeUrl(primaryRecipient, category);
            finalHeaders['List-Unsubscribe'] = `<${unsubUrl}>`;
            finalHeaders['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
            finalHtml = appendUnsubscribeFooter(html, primaryRecipient, category);
        }

        const finalTo = Array.isArray(to) ? allowedRecipients : allowedRecipients[0];
        const resend = new Resend(apiKey);
        const data = await resend.emails.send({
            from: 'GigConnAct <noreply@gigconnact.de>',
            to: finalTo,
            subject: subject,
            html: finalHtml,
            headers: finalHeaders
        });
        if (data && data.error) {
            console.error("Resend API returned error for", finalTo, data.error);
            if (throwOnError) {
                throw new Error(data.error.message || 'E-Mail konnte nicht versendet werden.');
            }
            return;
        }
        console.log("Email sent successfully to", finalTo, data);

        if (!skipMirror) {
            await mirrorEmailToUserChat({ to: finalTo, subject, html: finalHtml, eventId, musicianId });
        }
    } catch (error) {
        console.error("Failed to send email to", to, error);
        if (throwOnError) throw error;
    }
}

// Helper to fetch user details (email and display name) by ID (supports musician, event, or user ID)
async function getUserDetails(id) {
    try {
        if (!id) return null;
        let userId = id;
        let profileContactName = null;
        let profileName = null;
        let profileEmail = null;
        let profilePhone = null;
        let profileCompany = null;
        let profileOrganizerType = null;
        let profileRole = null;

        if (id.startsWith('mus_')) {
            const musDoc = await admin.firestore().collection('musicians').doc(id).get();
            if (musDoc.exists) {
                const musData = musDoc.data();
                userId = musData.creatorId || id.replace(/^mus_/, '');
                profileContactName = musData.contactName;
                profileName = musData.name;
                profileEmail = musData.email;
                profilePhone = musData.phone;
                profileRole = 'musician';
            } else {
                userId = id.replace(/^mus_/, '');
            }
        } else if (id.startsWith('evt_') || id.startsWith('event_')) {
            const eventDoc = await admin.firestore().collection('events').doc(id).get();
            if (eventDoc.exists) {
                const evtData = eventDoc.data();
                userId = evtData.creatorId || id.replace(/^(evt_|event_)/, '');
                profileContactName = evtData.clientName || evtData.contactName;
                profileName = evtData.name;
                profileEmail = evtData.clientEmail || evtData.email;
                profilePhone = evtData.clientPhone || evtData.phone;
                profileCompany = evtData.company;
                profileOrganizerType = evtData.organizerType;
                profileRole = 'organizer';
            } else {
                userId = id.replace(/^(evt_|event_)/, '');
            }
        }

        const userDoc = await admin.firestore().collection('users').doc(userId).get();
        let email = profileEmail || null;
        let displayName = null;
        let role = profileRole || 'musician';
        let phone = profilePhone || null;
        let company = profileCompany || null;
        let organizerType = profileOrganizerType || null;

        if (userDoc.exists) {
            const data = userDoc.data();
            email = data.email || email;
            role = data.role || role;
            phone = data.phone || phone;
            company = data.company || company;
            organizerType = data.organizerType || organizerType;
            displayName = data.name || data.contactName;
            if (!displayName && (data.firstName || data.lastName)) {
                displayName = `${data.firstName || ''} ${data.lastName || ''}`.trim();
            }
        }

        // Apply fallback hierarchy for name
        let finalName = displayName;
        if (!finalName || finalName.toLowerCase() === 'nutzer' || finalName.toLowerCase() === 'gigconnact nutzer') {
            finalName = profileContactName || profileName || 'Nutzer';
        }

        return {
            email: email,
            name: finalName,
            role: role,
            phone: phone,
            company: company,
            organizerType: organizerType
        };
    } catch (e) {
        console.error("Failed to fetch user details:", e);
    }
    return null;
}

// Helper to resolve the display name for a participant ID (musician name, event name, or user name)
async function getDisplayName(id) {
    try {
        if (!id) return 'Nutzer';
        if (id.startsWith('mus_')) {
            const musDoc = await admin.firestore().collection('musicians').doc(id).get();
            if (musDoc.exists) return musDoc.data().name || 'Musiker';
        } else if (id.startsWith('evt_') || id.startsWith('event_')) {
            const eventDoc = await admin.firestore().collection('events').doc(id).get();
            if (eventDoc.exists) return eventDoc.data().name || 'Veranstaltung';
        }
        const userDoc = await admin.firestore().collection('users').doc(id).get();
        if (userDoc.exists) {
            const data = userDoc.data();
            return data.firstName && data.lastName ? `${data.firstName} ${data.lastName}` : (data.contactName || 'Nutzer');
        }
    } catch (e) {
        console.error("Failed to fetch display name:", e);
    }
    return 'Nutzer';
}

// Helper to calculate estimated distance between two cities (mockup mapping matching frontend)
function getEstimatedDistance(city1, city2) {
    if (!city1 || !city2) return 250;

    const coords = {
        "berlin": { lat: 52.5200, lon: 13.4050 },
        "hamburg": { lat: 53.5511, lon: 9.9937 },
        "münchen": { lat: 48.1351, lon: 11.5820 },
        "muenchen": { lat: 48.1351, lon: 11.5820 },
        "köln": { lat: 50.9375, lon: 6.9603 },
        "koeln": { lat: 50.9375, lon: 6.9603 },
        "frankfurt": { lat: 50.1109, lon: 8.6821 },
        "stuttgart": { lat: 48.7758, lon: 9.1829 },
        "düsseldorf": { lat: 51.2271, lon: 6.7735 },
        "duesseldorf": { lat: 51.2271, lon: 6.7735 },
        "dortmund": { lat: 51.5136, lon: 7.4653 },
        "essen": { lat: 51.4556, lon: 7.0116 },
        "bremen": { lat: 53.0793, lon: 8.8017 },
        "leipzig": { lat: 51.3397, lon: 12.3731 },
        "dresden": { lat: 51.0504, lon: 13.7373 },
        "hannover": { lat: 52.3759, lon: 9.7320 },
        "nürnberg": { lat: 49.4521, lon: 11.0767 },
        "nuernberg": { lat: 49.4521, lon: 11.0767 },
        "augsburg": { lat: 48.3705, lon: 10.8978 },
        "bonn": { lat: 50.7374, lon: 7.0982 },
        "münster": { lat: 51.9607, lon: 7.6261 },
        "muenster": { lat: 51.9607, lon: 7.6261 },
        "karlsruhe": { lat: 49.0069, lon: 8.4037 },
        "mannheim": { lat: 49.4875, lon: 8.4660 }
    };

    function clean(city) {
        return city
            .replace(/\s*\(\d+\)\s*/g, '') // remove zip code in parentheses
            .replace(/\d+/g, '')            // remove any other numbers
            .trim()
            .toLowerCase();
    }

    const cities1 = city1.split(',').map(clean);
    const cities2 = city2.split(',').map(clean);

    let minDistance = Infinity;

    for (const c1 of cities1) {
        for (const c2 of cities2) {
            if (c1 === c2) {
                minDistance = 0;
                continue;
            }

            const p1 = coords[c1];
            const p2 = coords[c2];

            if (p1 && p2) {
                const R = 6371; // km
                const dLat = (p2.lat - p1.lat) * Math.PI / 180;
                const dLon = (p2.lon - p1.lon) * Math.PI / 180;
                const a = Math.sin(dLat/2) * Math.sin(dLat/2) +
                          Math.cos(p1.lat * Math.PI / 180) * Math.cos(p2.lat * Math.PI / 180) *
                          Math.sin(dLon/2) * Math.sin(dLon/2);
                const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
                const d = R * c;
                minDistance = Math.min(minDistance, d);
            } else {
                const key = [c1, c2].sort().join("-");
                const distances = {
                    "augsburg-münchen": 80,
                    "augsburg-stuttgart": 150,
                    "augsburg-nürnberg": 140,
                    "münchen-nürnberg": 170,
                    "münchen-stuttgart": 220,
                    "nürnberg-stuttgart": 210
                };
                const d = distances[key] !== undefined ? distances[key] : 250;
                minDistance = Math.min(minDistance, d);
            }
        }
    }

    if (minDistance === Infinity) {
        return 250;
    }
    return minDistance;
}

function isEventActive(e) {
    if (!e) return false;
    if (e.isActive === false || e.isActive === 'false') return false;
    if (e.isCanceled || e.musicianFound || e.isDeleted || e.deleted) return false;
    if (e.status === 'inactive' || e.status === 'canceled' || e.status === 'expired' || e.status === 'deleted') return false;
    if (e.date) {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const eventDate = new Date(e.date);
        eventDate.setHours(0, 0, 0, 0);
        if (!isNaN(eventDate.getTime())) {
            const limitDate = new Date(eventDate);
            limitDate.setDate(limitDate.getDate() + 1);
            if (today > limitDate) return false;
        }
    }
    return true;
}

function isMusicianActive(m) {
    if (!m) return false;
    if (m.isActive === false || m.isActive === 'false') return false;
    if (m.isDeleted || m.deleted) return false;
    if (m.status === 'inactive' || m.status === 'deleted') return false;
    return true;
}

// Helper to calculate match score matching frontend calculateMatch logic
function calculateMatch(musician, event, searcherRole = 'musician') {
    if (!musician || !event) return 0;

    // 1. Musiker-Typ (30 %)
    let typeScore = 0;
    const eventTypesRaw = event.musicianTypes || [];
    const eventTypes = Array.isArray(eventTypesRaw) 
        ? eventTypesRaw.map(t => String(t).trim().toLowerCase())
        : (typeof eventTypesRaw === 'string' ? eventTypesRaw.split(',').map(t => t.trim().toLowerCase()) : []);

    const musTypesRaw = musician.type || musician.musicianTypes || '';
    const musTypes = Array.isArray(musTypesRaw)
        ? musTypesRaw.map(t => String(t).trim().toLowerCase())
        : (typeof musTypesRaw === 'string' ? musTypesRaw.split(',').map(t => t.trim().toLowerCase()) : []);

    if (eventTypes.some(t => musTypes.includes(t))) {
        typeScore = 30;
    }

    // 2. Ort / Entfernung (10 %) – Musiker-Radius als einheitliche Basis
    let ortScore = 0;
    let isFarOutsideRadius = false;
    const hasLocations = Boolean(musician.location && event.location);
    const distance = getEstimatedDistance(musician.location, event.location);
    let effectiveRadius = musician.radius || 100;
    if (event.id && String(event.id).startsWith('evt_agency_')) {
        effectiveRadius = Math.max(effectiveRadius, 500);
    }
    if (distance <= effectiveRadius) {
        ortScore = 10;
    } else if (distance <= effectiveRadius + 50) {
        ortScore = 5;
    } else if (hasLocations) {
        isFarOutsideRadius = true;
    }

    // 3. Genres (20 %) – ab 1 Treffer starker Sockel, ab 2+ Treffern volle Punkte; bei 0 Treffern Cap 65 %
    let genresScore = 0;
    let hasZeroGenreMatch = false;
    const evGenres = event.genres || [];
    const musGenres = musician.genres || [];
    if (evGenres.length > 0) {
        const commonGenres = evGenres.filter(g => musGenres.some(mg => {
            const mgL = String(mg).trim().toLowerCase();
            const gL = String(g).trim().toLowerCase();
            if (mgL === gL) return true;
            if ((mgL === 'electro' && gL === 'elektronisch') || (mgL === 'elektronisch' && gL === 'electro')) return true;
            return false;
        }));
        if (commonGenres.length === 0) {
            genresScore = 0;
            hasZeroGenreMatch = true;
        } else {
            const targetCount = Math.min(evGenres.length, 2);
            const ratio = Math.min(1, commonGenres.length / targetCount);
            genresScore = (0.6 + 0.4 * ratio) * 20;
        }
    }

    // 4. Instrumente (5 %)
    let instScore = 0;
    const evInst = event.instruments || [];
    const musInst = musician.instruments || [];
    if (evInst.length > 0) {
        const commonInst = evInst.filter(i => musInst.some(mi => String(mi).toLowerCase() === String(i).toLowerCase()));
        instScore = (commonInst.length / evInst.length) * 5;
    }

    // 5. Spielzeit (2 %) – symmetrische Überschneidung
    let durScore = 0;
    const evMinD = event.minDuration !== undefined ? event.minDuration : (event.duration || 0);
    const evMaxD = event.maxDuration !== undefined ? event.maxDuration : (event.duration || 24);
    const musMinD = musician.minDuration !== undefined ? musician.minDuration : 0;
    const musMaxD = musician.maxDuration || 24;
    if (evMaxD >= musMinD && evMinD <= musMaxD) durScore = 2;

    // 6. Gage / Budget (10 %) – symmetrische Überschneidung + 20 % Toleranz
    let budgetScore = 0;
    const evMinB = event.minBudget !== undefined ? event.minBudget : (event.budget || 0);
    const evMaxB = event.maxBudget !== undefined ? event.maxBudget : (event.budget || 5000);
    const musMinB = musician.minBudget || 0;
    const musMaxB = musician.maxBudget !== undefined ? musician.maxBudget : (musician.minBudget || 5000);

    if (evMaxB >= musMinB && evMinB <= musMaxB) {
        budgetScore = 10;
    } else if (evMaxB * 1.2 >= musMinB && evMinB * 0.8 <= musMaxB) {
        budgetScore = 5;
    }

    // 7. Event-Typ (5 %)
    let eventTypeScore = 0;
    const musEventTypesRaw = musician.eventTypes || [];
    const musEventTypes = Array.isArray(musEventTypesRaw)
        ? musEventTypesRaw.map(t => String(t).trim().toLowerCase())
        : (typeof musEventTypesRaw === 'string' ? musEventTypesRaw.split(',').map(t => t.trim().toLowerCase()) : []);

    const evType = event.type || event.eventType || '';
    let evTypes = event.eventTypes;
    if (!evTypes) {
        evTypes = Array.isArray(evType)
            ? evType.map(t => String(t).trim().toLowerCase())
            : (typeof evType === 'string' ? evType.split(',').map(s => s.trim().toLowerCase()) : []);
    } else {
        evTypes = Array.isArray(evTypes)
            ? evTypes.map(t => String(t).trim().toLowerCase())
            : (typeof evTypes === 'string' ? evTypes.split(',').map(s => s.trim().toLowerCase()) : []);
    }

    if (evTypes.some(t => musEventTypes.includes(t.toLowerCase()))) {
        eventTypeScore = 5;
    }

    // 8. Verfügbarkeit / Datum (15 %) – bei Nicht-Verfügbarkeit Cap 65 %
    let dateScore = 0;
    let isAvailable = true;
    const hasAvailabilityCheck = Boolean(musician.availability && event.date);
    if (hasAvailabilityCheck) {
        isAvailable = false;
        const dObj = new Date(event.date);
        const dayNamesEn = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
        const dayNamesDe = ['sonntag', 'montag', 'dienstag', 'mittwoch', 'donnerstag', 'freitag', 'samstag'];
        const dayIdx = !isNaN(dObj.getTime()) ? dObj.getDay() : -1;
        const enLower = dayIdx >= 0 ? dayNamesEn[dayIdx] : '';
        const deLower = dayIdx >= 0 ? dayNamesDe[dayIdx] : '';
        if (Array.isArray(musician.availability)) {
            const lowerAvail = musician.availability.map(d => String(d || '').toLowerCase());
            if (musician.availability.includes(event.date) || (enLower && lowerAvail.includes(enLower)) || (deLower && lowerAvail.includes(deLower))) {
                isAvailable = true;
            }
        } else if (typeof musician.availability === 'object') {
            if (enLower && musician.availability[enLower] !== undefined) {
                isAvailable = !!musician.availability[enLower].available;
            } else {
                const isModified = musician.availability.modifiedDates && musician.availability.modifiedDates.includes(event.date);
                isAvailable = musician.availability.defaultState === 'all-selected' ? !isModified : Boolean(isModified);
            }
        }
    }
    if (isAvailable) {
        dateScore = 15;
    }

    // 9. Publikum (1,5 %) – symmetrische Überschneidung
    let publikumScore = 0;
    const evMinP = event.minPublikum || 0;
    const evMaxP = event.maxPublikum !== undefined ? event.maxPublikum : (event.minPublikum || 500);
    const musMinP = musician.minPublikum || 0;
    const musMaxP = musician.maxPublikum !== undefined ? musician.maxPublikum : (musician.minPublikum || 500);
    if (evMaxP >= musMinP && evMinP <= musMaxP) {
        publikumScore = 1.5;
    }

    // 10. Technik (1,5 %) – volle Punkte bei kompatibler Technik
    let matchesCount = 0;
    const normTech = (arr) => (Array.isArray(arr) ? arr : [arr || "Technik ist noch unklar"]).map(t =>
        t === "Technik vorhanden" ? "Technik ist vorhanden" : (t === "Technik nicht vorhanden" ? "Technik ist nicht vorhanden" : t)
    );
    const musTech = normTech(musician.technik);
    const evTech = normTech(event.technik);
    if (musTech.includes("Technik ist vorhanden") && evTech.includes("Technik ist vorhanden")) {
        matchesCount++;
    }
    if (musTech.includes("Technik ist noch unklar") && evTech.includes("Technik ist noch unklar")) {
        matchesCount++;
    }
    if (evTech.includes("Technik ist nicht vorhanden") && musTech.includes("Technik ist vorhanden")) {
        matchesCount++;
    }
    if (musTech.includes("Technik ist nicht vorhanden") && evTech.includes("Technik ist vorhanden")) {
        matchesCount++;
    }
    let extraScore = matchesCount > 0 ? 1.5 : 0;

    let totalScore = Math.round(typeScore + ortScore + genresScore + instScore + durScore + budgetScore + eventTypeScore + dateScore + publikumScore + extraScore);
    if ((hasAvailabilityCheck && !isAvailable) || hasZeroGenreMatch || isFarOutsideRadius) {
        totalScore = Math.min(totalScore, 65);
    }
    return Math.min(100, Math.max(0, totalScore));
}

// ==========================================
// REGEL 1: Neue Nachricht im Postfach
// ==========================================
exports.onNewChatMessage = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .firestore.document('chats/{chatId}')
    .onWrite(async (change, context) => {
        const before = change.before.exists ? change.before.data() : null;
        const after = change.after.exists ? change.after.data() : null;

        if (!after) return null; // Chat gelöscht

        const messagesBefore = before ? (before.messages || []) : [];
        const messagesAfter = after.messages || [];

        // Keine neuen Nachrichten hinzugefügt
        if (messagesAfter.length <= messagesBefore.length) return null;

        const latestMessage = messagesAfter[messagesAfter.length - 1];

        const chatIdParam = (context && context.params && context.params.chatId) ? String(context.params.chatId) : String(after.id || '');
        const isOfficialGigConnActChat = Boolean(
            after.isGigConnActOfficial === true ||
            chatIdParam.startsWith('chat_gigconnact_')
        );

        // System- und offizielle GigConnAct-Nachrichten NIEMALS erneut per E-Mail triggern (Endlosschleifen-Schutz!)
        if (
            !latestMessage.senderId ||
            latestMessage.senderName === 'System' ||
            latestMessage.senderId === 'system' ||
            latestMessage.senderId === 'gigconnact-official'
        ) {
            return null;
        }

        // Antwort eines Nutzers im offiziellen GigConnAct-Chat -> direkt an info@gigconnact.de weiterleiten (mit skipMirror: true, absolut schleifenfrei)
        if (isOfficialGigConnActChat) {
            try {
                const senderUser = await getUserDetails(latestMessage.senderId);
                const senderName = (senderUser && (senderUser.name || senderUser.displayName)) || await getDisplayName(latestMessage.senderId) || 'Nutzer';
                const senderEmail = (senderUser && senderUser.email) || 'Unbekannt';
                const senderRole = (senderUser && senderUser.role) || 'Nutzer';
                await sendEmail({
                    to: 'info@gigconnact.de',
                    subject: `[Antwort im Nachrichten-Chat] ${senderName} (${senderRole})`,
                    skipMirror: true,
                    html: `
                        <div style="font-family: Arial, sans-serif; padding: 20px; color: #1e293b; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #ffffff;">
                            <h2 style="color: #7c3aed; margin-top: 0;">Neue Antwort auf GigConnAct-Nachricht 💬</h2>
                            <p><strong>Von:</strong> ${senderName} (${senderEmail})</p>
                            <p><strong>Chat-ID:</strong> ${chatIdParam}</p>
                            <div style="background: #f8fafc; border-left: 4px solid #7c3aed; padding: 12px 16px; border-radius: 6px; margin: 16px 0; white-space: pre-wrap;">${String(latestMessage.text || '').trim()}</div>
                            ${senderEmail !== 'Unbekannt' ? `<p style="font-size: 0.85rem; color: #64748b;">Du kannst direkt per E-Mail an <a href="mailto:${senderEmail}">${senderEmail}</a> antworten.</p>` : ''}
                        </div>
                    `
                });
            } catch (fwdErr) {
                console.error('Error forwarding GigConnAct chat reply to info@gigconnact.de:', fwdErr);
            }
            return null;
        }

        // Empfänger ermitteln (die andere Partei im Chat)
        const recipientId = after.participants 
            ? after.participants.find(id => id !== latestMessage.senderId)
            : ((latestMessage.senderId === after.musicianId) ? after.organizerId : after.musicianId);

        const recipient = await getUserDetails(recipientId);
        if (!recipient || !recipient.email) {
            console.warn(`Kein Empfänger-Email für ID gefunden: ${recipientId}`);
            return null;
        }

        const senderName = await getDisplayName(latestMessage.senderId);

        let senderProfile = null;
        let isSenderMusician = false;
        try {
            const musDoc = await admin.firestore().collection('musicians').doc(latestMessage.senderId).get();
            if (musDoc.exists) {
                senderProfile = musDoc.data();
                isSenderMusician = true;
            } else {
                const evtDoc = await admin.firestore().collection('events').doc(latestMessage.senderId).get();
                if (evtDoc.exists) {
                    senderProfile = evtDoc.data();
                }
            }
        } catch (err) {
            console.error('Error fetching sender profile for chat email:', err);
        }

        const subject = `Neue Nachricht von ${senderName} 💬`;
        const html = getMessageEmailHtml({
            senderName: senderName,
            messageText: latestMessage.text,
            role: recipient.role,
            senderProfile: senderProfile,
            isSenderMusician: isSenderMusician,
            chatId: context.params.chatId || (after && after.id) || null
        });

        await sendEmail({ to: recipient.email, subject, html, skipMirror: true, category: 'reminders' });
        return null;
    });

// ==========================================
// REGEL 3: Neues Event im Umkreis (Jeden Tag um 17:00 Uhr Berliner Zeit)
// ==========================================
exports.dailyRadiusAlertsCheck = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .pubsub.schedule('0 17 * * *')
    .timeZone('Europe/Berlin')
    .onRun(async (context) => {
        const now = new Date();
        const oneDayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);

        // 1. Alle aktiven Musiker und Events laden
        const musiciansSnapshot = await admin.firestore().collection('musicians').get();
        const eventsSnapshot = await admin.firestore().collection('events').get();

        const musicians = [];
        musiciansSnapshot.forEach(doc => {
            const data = { id: doc.id, ...doc.data() };
            if (isMusicianActive(data)) musicians.push(data);
        });

        const events = [];
        eventsSnapshot.forEach(doc => {
            const data = { id: doc.id, ...doc.data() };
            if (isEventActive(data)) events.push(data);
        });

        // Neue Gigs (in den letzten 24 Stunden erstellt und aktiv)
        const newEvents = events.filter(e => isEventActive(e) && e.createdAt && new Date(e.createdAt) >= oneDayAgo);
        
        if (newEvents.length === 0) {
            console.log("Keine neuen Events in den letzten 24 Stunden.");
            return null;
        }

        console.log(`Starte täglichen Umkreis-Check um 17:00 Uhr. Neue Events: ${newEvents.length}`);

        const mailPromises = musicians.map(async (musician) => {
            if (!isMusicianActive(musician)) return null;
            // Keine Umkreis-Alerts an Admin-Profile
            if (isAdminEmail(musician.email) || musician.creatorId === 'info-gigconnact-admin') {
                return null;
            }
            if (musician.creatorId) {
                try {
                    const creatorDoc = await admin.firestore().collection('users').doc(musician.creatorId).get();
                    if (creatorDoc.exists && isAdminEmail(creatorDoc.data().email)) {
                        return null;
                    }
                } catch (e) {}
            }
            const matchedEvents = [];
            
            newEvents.forEach(event => {
                if (!isEventActive(event)) return;
                const distance = getEstimatedDistance(musician.location, event.location);
                const travelRadius = musician.radius || 100; // Default 100km
                if (distance <= travelRadius) {
                    matchedEvents.push({ ...event, distance });
                }
            });

            if (matchedEvents.length > 0) {
                const userDetails = await getUserDetails(musician.id); // musician.id entspricht user.uid
                if (userDetails && userDetails.email) {
                    if (isAdminEmail(userDetails.email)) {
                        console.log(`Skipping radius alert email for admin musician: ${userDetails.email}`);
                        return null;
                    }
                    const subject = `Neues Event in deiner Umgebung! 📍`;
                    const html = getRadiusEventEmailHtml({
                        userName: userDetails.name,
                        matches: matchedEvents,
                        profileId: musician.id
                    });
                    return sendEmail({ to: userDetails.email, subject, html, category: 'matches' });
                }
            }
            return null;
        });

        await Promise.all(mailPromises);
        return null;
    });

// ==========================================
// REGEL 2: Täglicher Top-Match Check (Jeden Tag um 08:00 Uhr Berliner Zeit)
// ==========================================
exports.dailyTopMatchesCheck = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .pubsub.schedule('0 8 * * *')
    .timeZone('Europe/Berlin')
    .onRun(async (context) => {
        const now = new Date();
        const oneDayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);

        // 1. Alle aktiven Musiker und Events laden
        const musiciansSnapshot = await admin.firestore().collection('musicians').get();
        const eventsSnapshot = await admin.firestore().collection('events').get();

        const musicians = [];
        musiciansSnapshot.forEach(doc => {
            const data = { id: doc.id, ...doc.data() };
            if (isMusicianActive(data)) musicians.push(data);
        });

        const events = [];
        eventsSnapshot.forEach(doc => {
            const data = { id: doc.id, ...doc.data() };
            if (isEventActive(data)) events.push(data);
        });

        // Neue Gigs (in den letzten 24 Stunden erstellt und aktiv)
        const newEvents = events.filter(e => isEventActive(e) && e.createdAt && new Date(e.createdAt) >= oneDayAgo);
        
        // Neue Musiker (in den letzten 24 Stunden erstellt und aktiv)
        const newMusicians = musicians.filter(m => isMusicianActive(m) && m.createdAt && new Date(m.createdAt) >= oneDayAgo);

        console.log(`Starte täglichen Match-Check. Neue Events: ${newEvents.length}, Neue Musiker: ${newMusicians.length}`);

        // A. Neue Top-Matches für Musiker ermitteln (neue Events der letzten 24h mit Score >= 70)
        const musicianPromises = musicians.map(async (musician) => {
            if (!isMusicianActive(musician)) return;
            // Keine Top-Matches an Admin-Musiker
            if (isAdminEmail(musician.email) || musician.creatorId === 'info-gigconnact-admin') {
                return;
            }
            if (musician.creatorId) {
                try {
                    const creatorDoc = await admin.firestore().collection('users').doc(musician.creatorId).get();
                    if (creatorDoc.exists && isAdminEmail(creatorDoc.data().email)) {
                        return;
                    }
                } catch (e) {}
            }
            const topMatches = [];
            newEvents.forEach(event => {
                if (!isEventActive(event)) return;
                const score = calculateMatch(musician, event, 'musician');
                if (score >= 70) {
                    topMatches.push({ ...event, matchScore: score });
                }
            });

            if (topMatches.length > 0) {
                const userDetails = await getUserDetails(musician.id);
                if (userDetails && userDetails.email) {
                    if (isAdminEmail(userDetails.email)) {
                        console.log(`Skipping daily top-matches email for admin musician: ${userDetails.email}`);
                        return;
                    }
                    const subject = `Neue Top-Ergebnisse auf GigConnAct (${topMatches.length} ${topMatches.length === 1 ? 'Vorschlag' : 'Vorschläge'})`;
                    const html = getTopMatchEmailHtml({
                        userName: userDetails.name,
                        role: 'musician',
                        profileName: musician.name || musician.title || '',
                        matches: topMatches,
                        profileId: musician.id,
                        unsubscribeUrl: buildUnsubscribeUrl(userDetails.email, 'matches'),
                        unsubscribeAllUrl: buildUnsubscribeUrl(userDetails.email, 'all')
                    });
                    await sendEmail({ 
                        to: userDetails.email, 
                        subject, 
                        html,
                        category: 'matches'
                    });
                }
            }
        });

        // B. Neue Top-Matches für Veranstalter ermitteln (neue Musiker der letzten 24h mit Score >= 70)
        const organizerPromises = events.map(async (event) => {
            if (!isEventActive(event)) return;
            // Keine Top-Matches / Mails an Admin-Events, Vermittlungsanfragen oder Admin-Konten
            if (event.isAgencyRequest || event.isMediation || event.contactType === 'mediation') return;
            if (event.creatorId === 'info-gigconnact-admin') return;
            if (isAdminEmail(event.clientEmail) || isAdminEmail(event.email)) return;
            if (event.creatorId) {
                try {
                    const creatorDoc = await admin.firestore().collection('users').doc(event.creatorId).get();
                    if (creatorDoc.exists && isAdminEmail(creatorDoc.data().email)) {
                        return;
                    }
                } catch (e) {}
            }

            const topMatches = [];
            newMusicians.forEach(musician => {
                if (!isMusicianActive(musician)) return;
                const score = calculateMatch(musician, event, 'organizer');
                if (score >= 70) {
                    topMatches.push({ ...musician, matchScore: score });
                }
            });

            if (topMatches.length > 0) {
                // Event-Creator-E-Mail laden
                const creatorId = event.creatorId;
                if (creatorId) {
                    const userDetails = await getUserDetails(creatorId);
                    if (userDetails && userDetails.email) {
                        if (isAdminEmail(userDetails.email)) {
                            console.log(`Skipping daily top-matches email for admin organizer: ${userDetails.email}`);
                            return;
                        }
                        const subject = `Neue Top-Ergebnisse für dein Event (${topMatches.length} Profil${topMatches.length > 1 ? 'e' : ''})`;
                        const html = getTopMatchEmailHtml({
                            userName: userDetails.name,
                            role: 'organizer',
                            profileName: event.name || event.title || '',
                            matches: topMatches,
                            profileId: event.id,
                            unsubscribeUrl: buildUnsubscribeUrl(userDetails.email, 'matches'),
                            unsubscribeAllUrl: buildUnsubscribeUrl(userDetails.email, 'all')
                        });
                        await sendEmail({ 
                            to: userDetails.email, 
                            subject, 
                            html,
                            category: 'matches'
                        });
                    }
                }
            }
        });

        await Promise.all([...musicianPromises, ...organizerPromises]);
         console.log("Täglicher Match-Check abgeschlossen.");
        return null;
    });

// ==========================================
// REGEL 4: E-Mail Bestätigungslink generieren und senden
// ==========================================
exports.sendCustomVerificationEmail = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .https.onCall(async (data, context) => {
        if (!context.auth) {
            throw new functions.https.HttpsError('unauthenticated', 'Bitte melde dich an.');
        }
        
        const email = context.auth.token.email || data.email;
        if (!email) {
            throw new functions.https.HttpsError('invalid-argument', 'Keine E-Mail-Adresse angegeben.');
        }

        try {
            const user = await admin.auth().getUser(context.auth.uid);
            let name = user.displayName || 'GigConnAct Nutzer';
            let role = 'musician';

            // Query user role and name from Firestore
            try {
                const userDoc = await admin.firestore().collection('users').doc(context.auth.uid).get();
                if (userDoc.exists) {
                    const userData = userDoc.data();
                    role = userData.role || role;
                    name = userData.firstName && userData.lastName 
                        ? `${userData.firstName} ${userData.lastName}` 
                        : (userData.contactName || name);
                }
            } catch (err) {
                console.error("Failed to query user doc for verification email:", err);
            }

            const actionCodeSettings = {
                url: 'https://www.gigconnact.de/#/verify-email',
                handleCodeInApp: false
            };

            const link = await admin.auth().generateEmailVerificationLink(email, actionCodeSettings);
            const html = getVerificationEmailHtml({ link, name, role });
            await sendEmail({
                to: email,
                subject: 'Bestätige deine E-Mail-Adresse bei GigConnAct 📧',
                html: html
            });
            return { success: true };
        } catch (error) {
            console.error("Failed to generate/send email verification link:", error);
            throw new functions.https.HttpsError('internal', error.message);
        }
    });

// ==========================================
// REGEL 5: Passwort-Reset-Link generieren und senden
// ==========================================
exports.sendCustomPasswordResetEmail = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .https.onCall(async (data, context) => {
        const email = data.email;
        if (!email) {
            throw new functions.https.HttpsError('invalid-argument', 'Keine E-Mail-Adresse angegeben.');
        }

        try {
            const user = await admin.auth().getUserByEmail(email);
            let name = user.displayName || 'GigConnAct Nutzer';
            let role = 'musician';

            // Query user role and name from Firestore
            try {
                let userSnapshot = await admin.firestore().collection('users').where('email', '==', email.toLowerCase()).get();
                if (userSnapshot.empty) {
                    userSnapshot = await admin.firestore().collection('users').where('email', '==', email).get();
                }
                if (!userSnapshot.empty) {
                    const userData = userSnapshot.docs[0].data();
                    role = userData.role || role;
                    name = userData.firstName && userData.lastName 
                        ? `${userData.firstName} ${userData.lastName}` 
                        : (userData.contactName || name);
                }
            } catch (err) {
                console.error("Failed to query user doc for password reset email:", err);
            }

            const actionCodeSettings = {
                url: 'https://www.gigconnact.de/#/login',
                handleCodeInApp: false
            };

            const link = await admin.auth().generatePasswordResetLink(email, actionCodeSettings);
            const html = getPasswordResetEmailHtml({ link, name, role });
            await sendEmail({
                to: email,
                subject: 'Passwort zurücksetzen für GigConnAct 🔑',
                html: html
            });
            return { success: true };
        } catch (error) {
            console.error("Failed to generate/send password reset link:", error);
            if (error.code === 'auth/user-not-found') {
                return { success: true, note: 'User not found' };
            }
            throw new functions.https.HttpsError('internal', error.message);
        }
    });

// ==========================================
// REGEL 6: Passwortlose Anmeldung / E-Mail Link generieren und senden
// ==========================================
exports.sendCustomSignInEmail = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .https.onCall(async (data, context) => {
        const email = data.email;
        let name = data.name || 'GigConnAct Nutzer';
        const isNewUser = data.isNewUser === true;
        let role = data.role;

        if (!email) {
            throw new functions.https.HttpsError('invalid-argument', 'Keine E-Mail-Adresse angegeben.');
        }

        // Query user role and name from Firestore if existing user
        if (!isNewUser) {
            try {
                let userSnapshot = await admin.firestore().collection('users').where('email', '==', email.toLowerCase().trim()).get();
                if (userSnapshot.empty) {
                    userSnapshot = await admin.firestore().collection('users').where('email', '==', email.trim()).get();
                }
                if (!userSnapshot.empty) {
                    const userData = userSnapshot.docs[0].data();
                    role = userData.role || role;
                    name = userData.firstName && userData.lastName 
                        ? `${userData.firstName} ${userData.lastName}` 
                        : (userData.contactName || name);
                } else {
                    const pendingDoc = await admin.firestore().collection('pendingRegistrations').doc(email.toLowerCase().trim()).get();
                    if (pendingDoc.exists) {
                        const pendingData = pendingDoc.data() || {};
                        role = pendingData.role || role || 'musician';
                        name = pendingData.firstName && pendingData.lastName
                            ? `${pendingData.firstName} ${pendingData.lastName}`
                            : (pendingData.contactName || pendingData.bandName || name);
                    } else {
                        console.warn(`User with email ${email} not found in users or pendingRegistrations collection for login link.`);
                        throw new functions.https.HttpsError('not-found', 'Diese E-Mail-Adresse ist nicht registriert.');
                    }
                }
            } catch (err) {
                if (err instanceof functions.https.HttpsError) {
                    throw err;
                }
                console.error("Failed to query user details for email:", err);
            }
        }

        try {
            const roleParam = role ? `&role=${encodeURIComponent(role)}` : '';
            const actionCodeSettings = {
                url: `https://www.gigconnact.de/?email=${encodeURIComponent(email)}${roleParam}`,
                handleCodeInApp: true
            };

            const link = await admin.auth().generateSignInWithEmailLink(email, actionCodeSettings);
            const html = getSignInEmailHtml({ link, name, isNewUser, role });
            
            const subject = isNewUser 
                ? 'Dein Registrierungs-Link für GigConnAct' 
                : 'Dein Anmeldelink für GigConnAct 🔐';

            await sendEmail({
                to: email,
                subject: subject,
                html: html
            });

            return { success: true };
        } catch (error) {
            console.error("Failed to generate/send sign-in link:", error);
            throw new functions.https.HttpsError('internal', error.message);
        }
    });

// ==========================================
// DSGVO: Unwiderrufliche Kontolöschung via Admin SDK
// ==========================================
exports.deleteUserAccountPermanently = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .https.onCall(async (data, context) => {
        const uid = context.auth ? context.auth.uid : (data && data.uid);
        let email = context.auth && context.auth.token && context.auth.token.email 
            ? context.auth.token.email 
            : (data && data.email);

        if (!uid && !email) {
            throw new functions.https.HttpsError('unauthenticated', 'Keine Benutzeridentifikation vorhanden.');
        }

        try {
            const db = admin.firestore();
            
            // If we have uid, get email from Auth or Firestore if not passed
            if (uid && !email) {
                try {
                    const authUser = await admin.auth().getUser(uid);
                    email = authUser.email;
                } catch (e) {
                    const userDoc = await db.collection('users').doc(uid).get();
                    if (userDoc.exists) {
                        email = userDoc.data().email;
                    }
                }
            }

            let emailLower = email ? String(email).trim().toLowerCase() : null;

            // Admin-Konto Schutz: Darf niemals gelöscht werden
            if (emailLower && isAdminEmail(emailLower)) {
                throw new functions.https.HttpsError('permission-denied', 'Das Admin-Konto kann nicht gelöscht werden.');
            }

            // Vor der Löschung: Benutzer-Informationen für Benachrichtigungs-Mails auslesen
            let userName = 'Nutzer';
            let userRole = 'Konto';

            if (uid) {
                const userDoc = await db.collection('users').doc(uid).get().catch(() => null);
                if (userDoc && userDoc.exists) {
                    const ud = userDoc.data();
                    if (ud.name || ud.displayName) userName = ud.name || ud.displayName;
                    if (ud.firstName) userName = ud.firstName + (ud.lastName ? ' ' + ud.lastName : '');
                    if (ud.role) userRole = ud.role === 'musician' ? 'Musiker' : (ud.role === 'organizer' ? 'Veranstalter' : ud.role);
                    if (!emailLower && ud.email) {
                        emailLower = String(ud.email).trim().toLowerCase();
                    }
                }
            }

            if (emailLower && isAdminEmail(emailLower)) {
                throw new functions.https.HttpsError('permission-denied', 'Das Admin-Konto kann nicht gelöscht werden.');
            }

            if (userName === 'Nutzer' && uid) {
                const musDoc = await db.collection('musicians').doc('mus_' + uid).get().catch(() => null);
                if (musDoc && musDoc.exists) {
                    const md = musDoc.data();
                    userName = md.name || md.contactName || userName;
                    userRole = 'Musiker';
                } else {
                    const evtDoc = await db.collection('events').doc('evt_' + uid).get().catch(() => null);
                    if (evtDoc && evtDoc.exists) {
                        const ed = evtDoc.data();
                        userName = ed.clientName || ed.name || userName;
                        userRole = 'Veranstalter';
                    }
                }
            }

            if (userName === 'Nutzer' && emailLower) {
                const musSnap = await db.collection('musicians').where('email', '==', emailLower).limit(1).get().catch(() => null);
                if (musSnap && !musSnap.empty) {
                    const md = musSnap.docs[0].data();
                    userName = md.name || md.contactName || userName;
                    userRole = 'Musiker';
                }
            }

            // 1. Delete from users collection
            if (uid) {
                await db.collection('users').doc(uid).delete().catch(() => {});
            }
            if (emailLower) {
                const usersSnap = await db.collection('users').where('email', '==', emailLower).get();
                for (const doc of usersSnap.docs) {
                    await doc.ref.delete().catch(() => {});
                }
                const usersOrigSnap = await db.collection('users').where('email', '==', email).get();
                for (const doc of usersOrigSnap.docs) {
                    await doc.ref.delete().catch(() => {});
                }
            }

            // 3. Delete from musicians collection
            if (uid) {
                const musCreatorSnap = await db.collection('musicians').where('creatorId', '==', uid).get();
                for (const doc of musCreatorSnap.docs) {
                    await doc.ref.delete().catch(() => {});
                }
                await db.collection('musicians').doc('mus_' + uid).delete().catch(() => {});
            }
            if (emailLower) {
                const musEmailSnap = await db.collection('musicians').where('email', '==', emailLower).get();
                for (const doc of musEmailSnap.docs) {
                    await doc.ref.delete().catch(() => {});
                }
            }

            // 4. Delete from events collection
            if (uid) {
                const evtCreatorSnap = await db.collection('events').where('creatorId', '==', uid).get();
                for (const doc of evtCreatorSnap.docs) {
                    await doc.ref.delete().catch(() => {});
                }
                await db.collection('events').doc('evt_' + uid).delete().catch(() => {});
            }
            if (emailLower) {
                const evtEmailSnap = await db.collection('events').where('email', '==', emailLower).get();
                for (const doc of evtEmailSnap.docs) {
                    await doc.ref.delete().catch(() => {});
                }
            }

            // 5. Delete pendingRegistrations
            if (emailLower) {
                await db.collection('pendingRegistrations').doc(emailLower).delete().catch(() => {});
            }

            // 6. Delete from Firebase Auth via Admin SDK (never fails with requires-recent-login!)
            if (uid) {
                try {
                    await admin.auth().deleteUser(uid);
                    console.log(`[deleteUserAccountPermanently] Auth user ${uid} deleted successfully.`);
                } catch (authErr) {
                    console.log("[deleteUserAccountPermanently] Auth user delete info:", authErr.message);
                }
            }
            if (emailLower) {
                try {
                    const authUser = await admin.auth().getUserByEmail(emailLower);
                    if (authUser) {
                        await admin.auth().deleteUser(authUser.uid);
                        console.log(`[deleteUserAccountPermanently] Auth user by email ${emailLower} deleted.`);
                    }
                } catch (authErr) {
                    console.log("[deleteUserAccountPermanently] getUserByEmail info:", authErr.message);
                }
            }

            // 7. E-Mail-Benachrichtigungen versenden
            // a) Bestätigungs-Mail an den gelöschten Nutzer
            if (emailLower) {
                const userSubject = 'Dein GigConnAct-Konto wurde gelöscht ℹ️';
                const userHtml = `
                    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 28px 24px; color: #1e293b; line-height: 1.6; border: 1px solid #e2e8f0; border-radius: 12px; background: #ffffff;">
                        <div style="text-align: center; margin-bottom: 24px;">
                            <h2 style="color: #7c3aed; margin: 0; font-size: 24px; font-weight: 800; letter-spacing: -0.5px;">GigConnAct</h2>
                            <p style="color: #64748b; margin-top: 6px; font-size: 14px;">Bestätigung deiner Kontolöschung</p>
                        </div>
                        <p>Hallo ${userName || 'liebe(r) Nutzer(in)'},</p>
                        <p>wir bestätigen hiermit, dass dein GigConnAct-Konto und alle damit verbundenen persönlichen Daten sowie Profile auf deinen Wunsch hin erfolgreich und vollständig gelöscht wurden.</p>
                        <p>Wir bedauern es sehr, dich als Teil unserer Community zu verlieren. Falls du in Zukunft wieder auf der Suche nach passenden Gigs oder Musikerinnen &amp; Musikern bist, bist du bei uns jederzeit herzlich wieder willkommen!</p>
                        <p style="margin-top: 24px;">Alles Gute für deinen weiteren Weg,<br><strong>Dein GigConnAct Team</strong></p>
                        <hr style="border: 0; border-top: 1px solid #e2e8f0; margin: 28px 0 16px 0;">
                        <p style="font-size: 12px; color: #94a3b8; text-align: center; margin: 0;">GigConnAct<br>Deine Kontakte für Live-Musik und Events | <a href="https://gigconnact.de" style="color: #7c3aed; text-decoration: none;">gigconnact.de</a></p>
                    </div>
                `;
                await sendEmail({
                    to: emailLower,
                    subject: userSubject,
                    html: userHtml
                });
            }

            // b) Info-Mail an Admin (info@gigconnact.de)
            const adminSubject = `[Admin-Info] Benutzerkonto gelöscht: ${emailLower || uid}`;
            const adminHtml = `
                <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; color: #1e293b; border: 1px solid #e2e8f0; border-radius: 12px; background: #ffffff;">
                    <h3 style="color: #dc2626; margin-top: 0; margin-bottom: 16px; font-size: 18px;">Ein Benutzerkonto wurde gelöscht</h3>
                    <table style="width: 100%; border-collapse: collapse; font-size: 14px;">
                        <tr style="border-bottom: 1px solid #f1f5f9;"><td style="padding: 10px 8px; font-weight: bold; width: 140px; color: #64748b;">E-Mail:</td><td style="padding: 10px 8px; color: #0f172a;">${emailLower || 'Nicht angegeben'}</td></tr>
                        <tr style="border-bottom: 1px solid #f1f5f9;"><td style="padding: 10px 8px; font-weight: bold; color: #64748b;">Name:</td><td style="padding: 10px 8px; color: #0f172a;">${userName}</td></tr>
                        <tr style="border-bottom: 1px solid #f1f5f9;"><td style="padding: 10px 8px; font-weight: bold; color: #64748b;">Rolle:</td><td style="padding: 10px 8px; color: #0f172a;">${userRole}</td></tr>
                        <tr style="border-bottom: 1px solid #f1f5f9;"><td style="padding: 10px 8px; font-weight: bold; color: #64748b;">UID:</td><td style="padding: 10px 8px; color: #0f172a; font-family: monospace; font-size: 12px;">${uid || 'Keine'}</td></tr>
                        <tr style="border-bottom: 1px solid #f1f5f9;"><td style="padding: 10px 8px; font-weight: bold; color: #64748b;">Zeitpunkt:</td><td style="padding: 10px 8px; color: #0f172a;">${new Date().toLocaleString('de-DE', { timeZone: 'Europe/Berlin' })}</td></tr>
                    </table>
                </div>
            `;
            await sendEmail({
                to: 'info@gigconnact.de',
                subject: adminSubject,
                html: adminHtml
            });

            return { success: true };
        } catch (error) {
            console.error("deleteUserAccountPermanently failed:", error);
            throw new functions.https.HttpsError('internal', error.message);
        }
    });

// ==========================================
// Chat Message Sender (Guaranteed Backend Delivery)
// ==========================================
exports.sendChatMessage = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .https.onCall(async (data, context) => {
        if (!context.auth) {
            throw new functions.https.HttpsError('unauthenticated', 'Bitte melde dich an.');
        }

        const uid = context.auth.uid;
        const { recipientId, text, eventId, chatId } = data;

        if (!text || typeof text !== 'string' || !text.trim()) {
            throw new functions.https.HttpsError('invalid-argument', 'Nachrichtentext darf nicht leer sein.');
        }
        if (!recipientId && !chatId) {
            throw new functions.https.HttpsError('invalid-argument', 'Kein Empfänger oder Chat angegeben.');
        }

        try {
            const userDoc = await admin.firestore().collection('users').doc(uid).get();
            const userData = userDoc.exists ? userDoc.data() : {};
            const isMusician = userData.role === 'musician';

            // Determine senderId
            let senderId = null;
            if (isMusician) {
                senderId = userData.profileId || null;
                if (!senderId) {
                    const musSnap = await admin.firestore().collection('musicians').where('creatorId', '==', uid).limit(1).get();
                    if (!musSnap.empty) senderId = musSnap.docs[0].id;
                }
            } else {
                senderId = userData.profileId || null;
                if (!senderId) {
                    const evtSnap = await admin.firestore().collection('events').where('creatorId', '==', uid).limit(1).get();
                    if (!evtSnap.empty) senderId = evtSnap.docs[0].id;
                }
            }
            if (!senderId) senderId = uid;

            const effectiveRecipientId = recipientId || null;
            let targetChatId = chatId || null;
            let chatDoc = null;

            if (targetChatId) {
                const docSnap = await admin.firestore().collection('chats').doc(targetChatId).get();
                if (docSnap.exists) {
                    chatDoc = docSnap;
                }
            }

            if (!chatDoc && effectiveRecipientId) {
                // Look for existing chat by participants
                const snap1 = await admin.firestore().collection('chats')
                    .where('participants', 'array-contains', senderId).get();
                chatDoc = snap1.docs.find(d => {
                    const parts = d.data().participants || [];
                    return parts.includes(effectiveRecipientId);
                }) || null;

                if (!chatDoc && uid !== senderId) {
                    const snap2 = await admin.firestore().collection('chats')
                        .where('participants', 'array-contains', uid).get();
                    chatDoc = snap2.docs.find(d => {
                        const parts = d.data().participants || [];
                        return parts.includes(effectiveRecipientId);
                    }) || null;
                }
            }

            const targetId = chatDoc ? chatDoc.id : (targetChatId || ("chat_" + Date.now() + "_" + Math.random().toString(36).substr(2, 5)));
            const now = new Date().toISOString();
            const newMessage = {
                senderId: senderId,
                text: text.trim(),
                timestamp: now
            };

            const isOfficialGigConnActChat = Boolean(
                (chatDoc && chatDoc.exists && chatDoc.data().isGigConnActOfficial) ||
                String(targetId).startsWith('chat_gigconnact_') ||
                effectiveRecipientId === 'gigconnact-official'
            );

            if (chatDoc && chatDoc.exists) {
                const currentData = chatDoc.data();
                const updatedMessages = [...(currentData.messages || []), newMessage];
                const partsSet = new Set([...(currentData.participants || []), senderId, uid]);
                if (effectiveRecipientId) partsSet.add(effectiveRecipientId);

                await admin.firestore().collection('chats').doc(targetId).update({
                    messages: updatedMessages,
                    participants: Array.from(partsSet),
                    updatedAt: now
                });
                // Hinweis: Weiterleitung an info@gigconnact.de erfolgt automatisch im Firestore-Trigger onNewChatMessage (schleifenfrei)
            } else {
                // Guard: New chats can only be created if an unlocked (paid) mediation exists between the parties (or official GigConnAct support thread)
                const isAdminSender = isAdminEmail(context.auth.token && context.auth.token.email);
                let hasUnlockedMediation = isAdminSender || isOfficialGigConnActChat;

                if (!hasUnlockedMediation && effectiveRecipientId) {
                    const pairIds = [
                        `med_pair_${senderId}_${effectiveRecipientId}`,
                        `med_pair_${effectiveRecipientId}_${senderId}`
                    ];
                    for (const pid of pairIds) {
                        const medSnap = await admin.firestore().collection('mediations').doc(pid).get();
                        if (medSnap.exists) {
                            const mData = medSnap.data();
                            if (mData.status === 'unlocked' && mData.paymentStatus === 'paid') {
                                hasUnlockedMediation = true;
                                break;
                            }
                        }
                    }
                }

                if (!hasUnlockedMediation) {
                    throw new functions.https.HttpsError(
                        'failed-precondition',
                        'Direkter Kontakt ist erst nach einem Match und freigeschalteter Vermittlung (6,99 €) möglich.'
                    );
                }

                const partsSet = new Set([senderId, uid]);
                if (effectiveRecipientId) partsSet.add(effectiveRecipientId);

                const newChatData = {
                    id: targetId,
                    participants: Array.from(partsSet),
                    messages: [newMessage],
                    updatedAt: now,
                    initiatorId: senderId
                };
                if (eventId) newChatData.eventId = eventId;

                await admin.firestore().collection('chats').doc(targetId).set(newChatData);
            }

            return {
                success: true,
                chatId: targetId,
                message: newMessage
            };
        } catch (error) {
            console.error("sendChatMessage backend error:", error);
            throw new functions.https.HttpsError('internal', error.message || 'Fehler beim Senden der Nachricht.');
        }
    });

function buildMusicianWelcomeEmailHtml(name, profileName, musicianId = '') {
    const musQuery = musicianId ? `?musicianId=${encodeURIComponent(musicianId)}` : '';
    const musAutopilotQuery = musicianId ? `?openAutopilot=1&musicianId=${encodeURIComponent(musicianId)}` : '?openAutopilot=1';
    return `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; padding: 20px 12px; background-color: #f8fafc; color: #1e293b;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width: 560px; margin: 0 auto; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; overflow: hidden;">
                <tr>
                    <td style="height: 5px; background-color: #7c3aed; background-image: linear-gradient(90deg, #7c3aed 0%, #2563eb 100%);"></td>
                </tr>
                <tr>
                    <td style="padding: 28px 28px 24px;">
                        <div style="text-align: center; margin-bottom: 16px;">
                            <img src="https://gigconnact.de/discoball.png" alt="GigConnAct" style="width: 54px; height: 54px; object-fit: contain;">
                        </div>
                        <h2 style="margin: 0 0 12px; font-size: 22px; color: #0f172a; text-align: center;">Willkommen bei GigConnAct! 🎸</h2>
                        <p style="margin: 0 0 12px; font-size: 15px; line-height: 1.6; color: #334155;">Hallo ${name},</p>
                        <p style="margin: 0 0 22px; font-size: 15px; line-height: 1.6; color: #334155;">
                            schön, dass du dabei bist! Dein Musiker-Profil <strong>„${profileName}“</strong> ist ab sofort online.
                        </p>
                        <div style="text-align: center;">
                            <div style="margin-bottom: 10px;">
                                <a href="https://www.gigconnact.de/#/events${musQuery}" style="background-color: #7c3aed; color: #ffffff; padding: 13px 20px; text-decoration: none; border-radius: 10px; font-weight: 700; font-size: 15px; display: inline-block; width: 290px; max-width: 100%; box-sizing: border-box; text-align: center;">Zum Gig-Markt</a>
                            </div>
                            <div>
                                <a href="https://www.gigconnact.de/#/vermittlungen${musAutopilotQuery}" style="background-color: #f5f3ff; color: #6d28d9; border: 1.5px solid #c4b5fd; padding: 12px 20px; text-decoration: none; border-radius: 10px; font-weight: 700; font-size: 15px; display: inline-block; width: 290px; max-width: 100%; box-sizing: border-box; text-align: center;">Zum Kontaktvermittlungsservice</a>
                            </div>
                        </div>
                    </td>
                </tr>
                <tr>
                    <td style="padding: 14px 24px 18px; border-top: 1px solid #f1f5f9; text-align: center; font-size: 12px; color: #94a3b8;">
                        GigConnAct<br>Deine Kontakte für Live-Musik und Events
                    </td>
                </tr>
            </table>
        </div>
    `;
}

function buildOrganizerWelcomeEmailHtml(submitterName, eventName, eventId) {
    return `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; padding: 20px 12px; background-color: #f8fafc; color: #1e293b;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width: 560px; margin: 0 auto; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; overflow: hidden;">
                <tr>
                    <td style="height: 5px; background-color: #2563eb; background-image: linear-gradient(90deg, #2563eb 0%, #3b82f6 100%);"></td>
                </tr>
                <tr>
                    <td style="padding: 28px 28px 24px;">
                        <div style="text-align: center; margin-bottom: 16px;">
                            <img src="https://gigconnact.de/discoball.png" alt="GigConnAct" style="width: 54px; height: 54px; object-fit: contain;">
                        </div>
                        <h2 style="margin: 0 0 12px; font-size: 22px; color: #0f172a; text-align: center;">Willkommen bei GigConnAct! 🎉</h2>
                        <p style="margin: 0 0 12px; font-size: 15px; line-height: 1.6; color: #334155;">Hallo ${submitterName},</p>
                        <p style="margin: 0 0 22px; font-size: 15px; line-height: 1.6; color: #334155;">
                            dein Event <strong>„${eventName}“</strong> ist jetzt kostenlos auf GigConnAct online.
                        </p>
                        <div style="text-align: center;">
                            <div style="margin-bottom: 10px;">
                                <a href="https://www.gigconnact.de/#/musicians?eventId=${eventId || ''}" style="background-color: #2563eb; color: #ffffff; padding: 13px 20px; text-decoration: none; border-radius: 10px; font-weight: 700; font-size: 15px; display: inline-block; width: 290px; max-width: 100%; box-sizing: border-box; text-align: center;">Zum Act-Markt</a>
                            </div>
                            <div>
                                <a href="https://www.gigconnact.de/#/vermittlungen${eventId ? `?eventId=${encodeURIComponent(eventId)}` : ''}" style="background-color: #eff6ff; color: #1d4ed8; border: 1.5px solid #93c5fd; padding: 12px 20px; text-decoration: none; border-radius: 10px; font-weight: 700; font-size: 15px; display: inline-block; width: 290px; max-width: 100%; box-sizing: border-box; text-align: center;">Zum Kontaktvermittlungsservice</a>
                            </div>
                        </div>
                    </td>
                </tr>
                <tr>
                    <td style="padding: 14px 24px 18px; border-top: 1px solid #f1f5f9; text-align: center; font-size: 12px; color: #94a3b8;">
                        GigConnAct<br>Deine Kontakte für Live-Musik und Events
                    </td>
                </tr>
            </table>
        </div>
    `;
}

// ==========================================
// NRW-Erkennung & Countdown-Helper (Start am 01. April)
// ==========================================
const NRW_CITY_KEYWORDS = [
    'nordrhein-westfalen', 'nrw',
    'köln', 'koeln', 'cologne', 'münster', 'muenster', 'bielefeld', 'bonn', 'dortmund',
    'düsseldorf', 'duesseldorf', 'essen', 'duisburg', 'bochum', 'wuppertal', 'gelsenkirchen',
    'mönchengladbach', 'moenchengladbach', 'aachen', 'krefeld', 'oberhausen', 'hagen', 'hamm',
    'mülheim', 'muelheim', 'leverkusen', 'solingen', 'herne', 'neuss', 'paderborn', 'bottrop',
    'recklinghausen', 'bergisch gladbach', 'remscheid', 'moers', 'siegen', 'gütersloh', 'guetersloh',
    'witten', 'iserlohn', 'düren', 'dueren', 'ratingen', 'lünen', 'luenen', 'marl', 'velbert',
    'minden', 'viersen', 'rheine', 'gladbeck', 'troisdorf', 'dorsten', 'detmold', 'arnsberg',
    'castrop-rauxel', 'lüdenscheid', 'luedenscheid', 'bocholt', 'lippstadt', 'dinslaken', 'herford',
    'kerpen', 'dormagen', 'grevenbroich', 'herten', 'bergheim', 'wesel', 'hürth', 'huerth',
    'langenfeld', 'unna', 'euskirchen', 'stolberg', 'eschweiler', 'sankt augustin', 'hilden',
    'meerbusch', 'hattingen', 'pulheim', 'ahlen', 'bad salzuflen', 'menden', 'frechen', 'kleve',
    'ibbenbüren', 'ibbenbueren', 'gummersbach', 'willich', 'bergkamen', 'bad oeynhausen', 'gronau',
    'erftstadt', 'soest', 'bornheim', 'schwerte', 'hennef', 'brühl', 'bruehl', 'bünde', 'buende',
    'erkrath', 'kaarst', 'kamen', 'löhne', 'loehne', 'nettetal', 'borken', 'monheim', 'siegburg',
    'lemgo', 'königswinter', 'koenigswinter', 'coesfeld', 'warendorf', 'olpe', 'steinfurt',
    'heinsberg', 'mettmann', 'rhein-sieg', 'rhein-erft', 'oberberg', 'hochsauerland', 'ruhrgebiet'
];

function isNrwPostalCode(zipStr) {
    if (!zipStr) return false;
    const match = String(zipStr).match(/\b(\d{5})\b/);
    if (!match) return false;
    const n = parseInt(match[1], 10);
    return (
        (n >= 32000 && n <= 33829) ||
        (n >= 40000 && n <= 42999) ||
        (n >= 44000 && n <= 48739) ||
        (n >= 50000 && n <= 53949) ||
        (n >= 57000 && n <= 59969)
    );
}

function isNrwMusician(musician) {
    if (!musician || typeof musician !== 'object') return false;
    const rawFields = [
        musician.state,
        musician.bundesland,
        musician.region,
        musician.location,
        musician.city,
        musician.zip,
        musician.plz,
        musician.postalCode
    ].filter(Boolean).map(v => String(v).trim());

    const combined = rawFields.join(' ').toLowerCase();
    if (!combined) return false;

    if (isNrwPostalCode(combined)) return true;

    for (const kw of NRW_CITY_KEYWORDS) {
        const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`(^|[^a-zäöüß])${escaped}($|[^a-zäöüß])`, 'i');
        if (re.test(combined)) return true;
    }

    return false;
}

function getBerlinDateParts(date = new Date()) {
    const fmt = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Europe/Berlin',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    });
    const [y, m, d] = fmt.format(date).split('-').map(Number);
    return { year: y, month: m, day: d };
}

function getNextAprilFirstIso(referenceDate = new Date()) {
    const { year, month, day } = getBerlinDateParts(referenceDate);
    // Wenn wir noch vor dem 01. April sind -> aktuelles Jahr, sonst nächstes Jahr
    const targetYear = (month < 4) ? year : (year + 1);
    return `${targetYear}-04-01`;
}

function getDaysBetweenIsoDates(fromDate, targetIso) {
    const { year, month, day } = getBerlinDateParts(fromDate);
    const fromUtc = Date.UTC(year, month - 1, day);
    const [ty, tm, td] = String(targetIso).split('-').map(Number);
    const targetUtc = Date.UTC(ty, tm - 1, td);
    return Math.round((targetUtc - fromUtc) / (24 * 60 * 60 * 1000));
}

function getNrwCountdownSubject(stage, daysRemaining) {
    const d = Math.max(0, Math.round(daysRemaining));
    switch (stage) {
        case 'day0':
            return `⏳ Countdown läuft: Noch ${d} ${d === 1 ? 'Tag' : 'Tage'} bis zum Veranstalter-Start!`;
        case 'month1':
            return `⏳ Update: Nur noch ${d} ${d === 1 ? 'Tag' : 'Tage'} bis zum Veranstalter-Start auf GigConnAct!`;
        case 'month2':
            return `🔥 Endspurt: Noch ${d} ${d === 1 ? 'Tag' : 'Tage'} bis zur Veranstalter-Öffnung auf GigConnAct!`;
        case 'weekBefore':
            return `🎸 Noch 1 Woche bis zum offiziellen Veranstalter-Start auf GigConnAct!`;
        case 'dayBefore':
            return `🎉 Morgen geht es offiziell los – GigConnAct öffnet für Veranstalter!`;
        default:
            return `⏳ Countdown zum Veranstalter-Start auf GigConnAct (noch ${d} ${d === 1 ? 'Tag' : 'Tage'})`;
    }
}

// ==========================================
// REGEL 4: Bestätigungs- & Admin-Mails bei Musiker-Profil-Erstellung
// ==========================================
exports.onMusicianProfileCreated = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .firestore.document('musicians/{musicianId}')
    .onCreate(async (snapshot, context) => {
        const musician = snapshot.data();
        if (!snapshot.exists || !musician) return null;

        const musicianId = (context && context.params && context.params.musicianId) ? String(context.params.musicianId) : String(snapshot.id || musician.id || '');
        const isDemoMusician = Boolean(
            musician.isDemo === true ||
            musicianId.startsWith('mus_gen_') ||
            musicianId.startsWith('demo_') ||
            musicianId === 'mus_1_dup' ||
            /^mus_(\d+|zero|five)$/.test(musicianId)
        );
        if (isDemoMusician) {
            console.log(`Skipping onMusicianProfileCreated emails for demo profile: ${musicianId}`);
            return null;
        }

        const userDetails = await getUserDetails(musician.id);
        const email = musician.email || (userDetails ? userDetails.email : null);
        const phone = musician.phone || (userDetails ? userDetails.phone : null);
        const name = musician.contactName || musician.name || (userDetails ? userDetails.name : 'Nutzer');

        const isCreatedViaAutopilot = Boolean(musician.createdViaAutopilot === true);

        if (email && !isCreatedViaAutopilot) {
            const musicianSubject = `Willkommen bei GigConnAct! Dein Musiker-Profil ist online 🎸`;
            const musicianHtml = buildMusicianWelcomeEmailHtml(name, musician.name || 'Dein Act', musicianId);
            await sendEmail({ to: email, subject: musicianSubject, html: musicianHtml, musicianId });

            // Alle Musiker mit eigenem Account: Sofortige Countdown-Mail am 1. Tag der Registrierung
            {
                const now = new Date();
                const nowIso = now.toISOString();
                const targetIso = getNextAprilFirstIso(now);
                const daysRemaining = getDaysBetweenIsoDates(now, targetIso);
                if (daysRemaining > 0) {
                    const countdownSubject = getNrwCountdownSubject('day0', daysRemaining);
                    const countdownHtml = getNrwAprilCountdownEmailHtml({
                        userName: name,
                        profileName: musician.name || 'Dein Act',
                        location: musician.location || '',
                        daysRemaining,
                        stage: 'day0',
                        targetDateLabel: '01. April'
                    });
                    await sendEmail({ to: email, subject: countdownSubject, html: countdownHtml, category: 'marketing' });
                    try {
                        await snapshot.ref.set({
                            nrwLaunchCountdown: {
                                isNrw: true,
                                targetDate: targetIso,
                                registeredAt: musician.createdAt || nowIso,
                                day0SentAt: nowIso
                            }
                        }, { merge: true });
                    } catch (trackErr) {
                        console.warn('[onMusicianProfileCreated] Failed to store nrwLaunchCountdown:', trackErr.message);
                    }
                }
            }
        }

        // 2. Info-Mail an Admin (info@gigconnact.de)
        const adminSubject = `[Admin-Info] Neues Musiker-Profil: ${musician.name}`;
        const adminHtml = `
            <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; border: 1px solid #e2e8f0; border-radius: 8px; background: #fff;">
                <h3 style="color: #7c3aed; margin-top: 0;">Ein neues Musiker-Profil wurde erstellt</h3>
                <table style="width: 100%; border-collapse: collapse; margin-top: 10px;">
                    <tr style="border-bottom: 1px solid #edf2f7;"><td style="padding: 8px; font-weight: bold; width: 150px;">Name/Band:</td><td style="padding: 8px;">${musician.name}</td></tr>
                    <tr style="border-bottom: 1px solid #edf2f7;"><td style="padding: 8px; font-weight: bold;">Standort:</td><td style="padding: 8px;">${musician.location} (Radius: ${musician.radius || 150} km)</td></tr>
                    <tr style="border-bottom: 1px solid #edf2f7;"><td style="padding: 8px; font-weight: bold;">Instrumente:</td><td style="padding: 8px;">${Array.isArray(musician.instruments) ? musician.instruments.join(', ') : (musician.instruments || 'Keine')}</td></tr>
                    <tr style="border-bottom: 1px solid #edf2f7;"><td style="padding: 8px; font-weight: bold;">Genres:</td><td style="padding: 8px;">${Array.isArray(musician.genres) ? musician.genres.join(', ') : (musician.genres || 'Keine')}</td></tr>
                    <tr style="border-bottom: 1px solid #edf2f7;"><td style="padding: 8px; font-weight: bold;">Gage:</td><td style="padding: 8px;">${musician.minBudget || 0} - ${musician.maxBudget || 5000} €</td></tr>
                    <tr style="border-bottom: 1px solid #edf2f7;"><td style="padding: 8px; font-weight: bold;">Kontakt:</td><td style="padding: 8px;">${name} (${email || 'Keine Mail'}${phone ? ` | Tel: ${phone}` : ''})</td></tr>
                </table>
            </div>
        `;
        await sendEmail({ to: 'info@gigconnact.de', subject: adminSubject, html: adminHtml });

        // RBAC / DSGVO: Private Kontaktfelder sofort in geschützte privateContacts-Collection auslagern
        try {
            await sanitizeAndMovePrivateContacts(admin.firestore(), 'musicians', musicianId, musician);
        } catch (sanErr) {
            console.warn('[onMusicianProfileCreated] sanitizeAndMovePrivateContacts warning:', sanErr.message);
        }

        return null;
    });

// ==========================================
// REGEL 5: Bestätigungs- & Admin-Mails bei Event-Erstellung
// ==========================================
exports.onEventProfileCreated = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .firestore.document('events/{eventId}')
    .onCreate(async (snapshot, context) => {
        const event = snapshot.data();
        if (!snapshot.exists || !event) return null;

        const eventId = (context && context.params && context.params.eventId) ? String(context.params.eventId) : String(snapshot.id || event.id || '');
        const isDemoEvent = Boolean(
            event.isDemo === true ||
            eventId.startsWith('evt_gen_') ||
            eventId.startsWith('demo_') ||
            /^evt_\d+$/.test(eventId)
        );
        if (isDemoEvent) {
            console.log(`Skipping onEventProfileCreated emails for demo event: ${eventId}`);
            return null;
        }
        const userDetails = await getUserDetails(event.creatorId);

        // Determine true submitter / contact info (especially for agency requests / mediation inquiries / Kontaktvermittlungsservice where no regular Welcome/Event-Online mail should be sent)
        const isAgencyRequest = Boolean(
            event.isAgencyRequest ||
            event.isMediation ||
            event.contactType === 'mediation' ||
            event.source === 'auto_offer_request' ||
            event.autoDispatchEnabled === true
        );

        // Submitter Name
        let submitterName = event.clientName || null;
        if (!submitterName && event.contactName && !event.contactName.includes('GigConnAct')) {
            submitterName = event.contactName;
        }
        if (!submitterName && userDetails && userDetails.name && !userDetails.name.includes('GigConnAct')) {
            submitterName = userDetails.name;
        }
        if (!submitterName) {
            submitterName = event.contactName || 'Veranstalter';
        }

        // Submitter Email
        let submitterEmail = null;
        if (event.clientEmail && !event.clientEmail.includes('gigconnact')) {
            submitterEmail = event.clientEmail;
        } else if (userDetails && userDetails.email && !userDetails.email.includes('gigconnact')) {
            submitterEmail = userDetails.email;
        } else if (event.email && !event.email.includes('gigconnact')) {
            submitterEmail = event.email;
        } else {
            submitterEmail = event.clientEmail || event.email || (userDetails ? userDetails.email : null);
        }

        // Submitter Phone
        let submitterPhone = null;
        const placeholderPhones = ['+49 170 1234567', '+49 89 9876540'];
        if (event.clientPhone && !placeholderPhones.includes(event.clientPhone)) {
            submitterPhone = event.clientPhone;
        } else if (userDetails && userDetails.phone && !placeholderPhones.includes(userDetails.phone)) {
            submitterPhone = userDetails.phone;
        } else if (event.phone && !placeholderPhones.includes(event.phone)) {
            submitterPhone = event.phone;
        } else {
            submitterPhone = event.clientPhone || event.phone || (userDetails ? userDetails.phone : null);
        }

        // Submitter Company & Organizer Type
        const submitterCompany = event.company || (userDetails ? userDetails.company : null);
        const submitterType = event.organizerType || (userDetails ? userDetails.organizerType : null);

        // Referenced musician (if organizer sent inquiry directly from a musician profile)
        const refMusician = event.referencedMusicianName ? `${event.referencedMusicianName}${event.referencedMusicianId ? ` (${event.referencedMusicianId})` : ''}` : null;

        // Formatted Date & Time
        let formattedDate = event.date || (Array.isArray(event.dates) ? event.dates.join(', ') : 'Keine Angabe');
        if (event.eventStartTime || event.eventEndTime) {
            formattedDate += ` (${event.eventStartTime || ''} - ${event.eventEndTime || ''} Uhr)`.replace(' -  Uhr', ' Uhr').replace('( - ', '(');
        }

        // Budget string
        let budgetStr = 'Keine Angabe';
        if (event.budget) {
            budgetStr = `${event.budget} €`;
        } else if (event.minBudget || event.maxBudget) {
            budgetStr = `${event.minBudget || 0} - ${event.maxBudget || 0} €`;
        }

        // Genres & Instruments
        const genresStr = Array.isArray(event.genres) ? event.genres.join(', ') : (event.genres || 'Keine Angabe');
        const instrumentsStr = Array.isArray(event.instruments) ? event.instruments.join(', ') : (event.instruments || 'Keine Angabe');
        const musicianTypesStr = Array.isArray(event.musicianTypes) ? event.musicianTypes.join(', ') : (event.musicianTypes || 'Keine Angabe');
        const technikStr = Array.isArray(event.technik) ? event.technik.join(', ') : (event.technik || 'Keine Angabe');

        // 1. Mail an den Veranstalter (NUR bei regulären Events, NICHT bei Vermittlungsanfragen und NICHT an Admin-Mailadresse)
        if (!isAgencyRequest && submitterEmail && !isAdminEmail(submitterEmail)) {
            const eventSubject = `Dein Event bei GigConnAct ist online! 🎉`;
            const eventHtml = buildOrganizerWelcomeEmailHtml(submitterName, event.name || 'Dein Event', eventId);
            try {
                await sendEmail({ to: submitterEmail, subject: eventSubject, html: eventHtml });
            } catch (err) {
                console.error("Failed to send organizer event confirmation email:", err);
            }
        }

        // 2. Info-Mail an Admin (info@gigconnact.de)
        const typeBadge = isAgencyRequest ? '⚡ VERMITTLUNGSANFRAGE' : '📅 EVENT';
        const badgeBg = isAgencyRequest ? '#7c3aed' : '#0ea5e9';
        const adminSubject = isAgencyRequest
            ? `[Vermittlungsanfrage] Neues Event: "${event.name}" (${submitterName})`
            : `[Admin-Info] Neues Event erstellt: "${event.name}" (${submitterName})`;

        const adminHtml = `
            <div style="font-family: Arial, sans-serif; padding: 24px; color: #1e293b; max-width: 650px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #ffffff;">
                <div style="margin-bottom: 16px;">
                    <span style="display: inline-block; background: ${badgeBg}; color: #ffffff; padding: 4px 12px; border-radius: 9999px; font-size: 11px; font-weight: 700; letter-spacing: 0.5px; text-transform: uppercase;">
                        ${typeBadge}
                    </span>
                    <h2 style="color: #0f172a; margin: 12px 0 6px 0; font-size: 20px;">
                        ${isAgencyRequest ? 'Neue Vermittlungsanfrage eingegangen' : 'Neues Event erstellt'}
                    </h2>
                    <p style="color: #64748b; font-size: 14px; margin: 0;">
                        Ein Veranstalter hat folgendes Event erstellt. Hier sind alle Details & Kontaktdaten:
                    </p>
                </div>

                <!-- Kontaktdaten Box -->
                <div style="background: #f8fafc; border: 1px solid #cbd5e1; border-left: 4px solid ${badgeBg}; border-radius: 8px; padding: 16px; margin: 20px 0;">
                    <h3 style="margin-top: 0; margin-bottom: 12px; color: #0f172a; font-size: 15px;">
                        👤 Kontaktdaten des Veranstalters
                    </h3>
                    <table style="width: 100%; border-collapse: collapse; font-size: 14px;">
                        <tr style="border-bottom: 1px solid #e2e8f0;">
                            <td style="padding: 6px 0; font-weight: 600; width: 140px; color: #475569;">Name:</td>
                            <td style="padding: 6px 0; color: #0f172a; font-weight: bold;">${submitterName}</td>
                        </tr>
                        <tr style="border-bottom: 1px solid #e2e8f0;">
                            <td style="padding: 6px 0; font-weight: 600; color: #475569;">E-Mail:</td>
                            <td style="padding: 6px 0;">
                                ${submitterEmail ? `<a href="mailto:${submitterEmail}" style="color: #0284c7; text-decoration: underline; font-weight: 600;">${submitterEmail}</a>` : '<span style="color: #94a3b8;">Nicht angegeben</span>'}
                            </td>
                        </tr>
                        <tr style="border-bottom: 1px solid #e2e8f0;">
                            <td style="padding: 6px 0; font-weight: 600; color: #475569;">Telefon / Mobil:</td>
                            <td style="padding: 6px 0;">
                                ${submitterPhone ? `<a href="tel:${String(submitterPhone).replace(/\\s+/g, '')}" style="color: #0284c7; text-decoration: underline; font-weight: 600;">${submitterPhone}</a>` : '<span style="color: #94a3b8;">Nicht angegeben</span>'}
                            </td>
                        </tr>
                        ${submitterCompany ? `
                        <tr style="border-bottom: 1px solid #e2e8f0;">
                            <td style="padding: 6px 0; font-weight: 600; color: #475569;">Firma / Verein:</td>
                            <td style="padding: 6px 0; color: #0f172a;">${submitterCompany}</td>
                        </tr>` : ''}
                        ${submitterType ? `
                        <tr>
                            <td style="padding: 6px 0; font-weight: 600; color: #475569;">Veranstalter-Typ:</td>
                            <td style="padding: 6px 0; color: #0f172a;">${submitterType}</td>
                        </tr>` : ''}
                    </table>
                </div>

                <!-- Event Details Box -->
                <div style="border: 1px solid #e2e8f0; border-radius: 8px; padding: 16px; margin-bottom: 20px;">
                    <h3 style="margin-top: 0; margin-bottom: 12px; color: #0f172a; font-size: 15px;">
                        📋 Event-Details
                    </h3>
                    <table style="width: 100%; border-collapse: collapse; font-size: 14px;">
                        <tr style="border-bottom: 1px solid #f1f5f9;">
                            <td style="padding: 6px 0; font-weight: 600; width: 140px; color: #475569;">Eventname:</td>
                            <td style="padding: 6px 0; color: #0f172a; font-weight: bold;">${event.name || 'Unbenanntes Event'}</td>
                        </tr>
                        <tr style="border-bottom: 1px solid #f1f5f9;">
                            <td style="padding: 6px 0; font-weight: 600; color: #475569;">Art des Events:</td>
                            <td style="padding: 6px 0; color: #0f172a;">${event.type || 'Keine Angabe'}</td>
                        </tr>
                        <tr style="border-bottom: 1px solid #f1f5f9;">
                            <td style="padding: 6px 0; font-weight: 600; color: #475569;">Datum & Zeit:</td>
                            <td style="padding: 6px 0; color: #0f172a;">${formattedDate}</td>
                        </tr>
                        <tr style="border-bottom: 1px solid #f1f5f9;">
                            <td style="padding: 6px 0; font-weight: 600; color: #475569;">Ort:</td>
                            <td style="padding: 6px 0; color: #0f172a;">${event.location || 'Keine Angabe'}</td>
                        </tr>
                        <tr style="border-bottom: 1px solid #f1f5f9;">
                            <td style="padding: 6px 0; font-weight: 600; color: #475569;">Budget / Gage:</td>
                            <td style="padding: 6px 0; color: #0f172a; font-weight: bold;">${budgetStr}</td>
                        </tr>
                        <tr style="border-bottom: 1px solid #f1f5f9;">
                            <td style="padding: 6px 0; font-weight: 600; color: #475569;">Musikrichtung:</td>
                            <td style="padding: 6px 0; color: #0f172a;">${genresStr}</td>
                        </tr>
                        <tr style="border-bottom: 1px solid #f1f5f9;">
                            <td style="padding: 6px 0; font-weight: 600; color: #475569;">Gesuchte Besetzung:</td>
                            <td style="padding: 6px 0; color: #0f172a;">${musicianTypesStr}</td>
                        </tr>
                        <tr style="border-bottom: 1px solid #f1f5f9;">
                            <td style="padding: 6px 0; font-weight: 600; color: #475569;">Instrumente:</td>
                            <td style="padding: 6px 0; color: #0f172a;">${instrumentsStr}</td>
                        </tr>
                        <tr style="border-bottom: 1px solid #f1f5f9;">
                            <td style="padding: 6px 0; font-weight: 600; color: #475569;">Technik vor Ort:</td>
                            <td style="padding: 6px 0; color: #0f172a;">${technikStr}</td>
                        </tr>
                        ${refMusician ? `
                        <tr style="border-bottom: 1px solid #f1f5f9; background: #faf5ff;">
                            <td style="padding: 6px 4px; font-weight: 600; color: #6b21a8;">Direktanfrage für:</td>
                            <td style="padding: 6px 4px; color: #6b21a8; font-weight: bold;">${refMusician}</td>
                        </tr>` : ''}
                        <tr style="border-bottom: 1px solid #f1f5f9;">
                            <td style="padding: 6px 0; font-weight: 600; color: #475569;">Publikum:</td>
                            <td style="padding: 6px 0; color: #0f172a;">${event.publikum || (event.minPublikum ? `${event.minPublikum} - ${event.maxPublikum}` : 'Keine Angabe')}</td>
                        </tr>
                        <tr>
                            <td style="padding: 6px 0; font-weight: 600; color: #475569; vertical-align: top;">Beschreibung / Notiz:</td>
                            <td style="padding: 6px 0; color: #334155; line-height: 1.5; white-space: pre-wrap;">${event.description || 'Keine Beschreibung angegeben'}</td>
                        </tr>
                    </table>
                </div>

                <div style="text-align: center; margin-top: 24px;">
                    <a href="https://gigconnact.de/#/event-details?id=${eventId}" style="background: ${badgeBg}; color: #ffffff; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold; font-size: 14px; display: inline-block;">
                        Event im Dashboard öffnen
                    </a>
                </div>

                <hr style="border: 0; border-top: 1px solid #e2e8f0; margin-top: 30px; margin-bottom: 12px;">
                <p style="font-size: 11px; color: #94a3b8; text-align: center; margin: 0;">
                    GigConnAct System-Benachrichtigung &bull; Event-ID: ${eventId}
                </p>
            </div>
        `;

        await sendEmail({ to: 'info@gigconnact.de', subject: adminSubject, html: adminHtml });

        // RBAC / DSGVO: Private Kontaktfelder sofort in geschützte privateContacts-Collection auslagern
        try {
            await sanitizeAndMovePrivateContacts(admin.firestore(), 'events', eventId, event);
        } catch (sanErr) {
            console.warn('[onEventProfileCreated] sanitizeAndMovePrivateContacts warning:', sanErr.message);
        }

        return null;
    });

// ==========================================
// REGEL 6: HTTPS Callable zum Senden der Vorschlagsliste an den Veranstalter
// ==========================================
exports.sendRecommendationList = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .https.onCall(async (data, context) => {
        const { mediationId, organizerEmail, eventName, musicianIds, baseUrl, subject, customMessage, eventDate } = data;
        if (!mediationId || !organizerEmail || !eventName || !musicianIds || !baseUrl) {
            throw new functions.https.HttpsError('invalid-argument', 'Fehlende Parameter.');
        }

        // Validate calling authorization: either admin is logged in OR it is a valid matching mediation check
        let isAdmin = false;
        if (context.auth) {
            const adminEmails = ['info@gigconnact.de', 'gigconnact@gmail.com'];
            if (adminEmails.includes(context.auth.token.email)) {
                isAdmin = true;
            }
        }

        try {
            // Verify mediation document to prevent unauthorized email spam
            let medDoc = await admin.firestore().collection('mediations').doc(mediationId).get();
            if (!medDoc.exists) {
                const newMediation = data.mediationData || {
                    id: mediationId,
                    organizerEmail: organizerEmail,
                    eventName: eventName,
                    eventDate: eventDate || null,
                    musicianIds: musicianIds,
                    status: 'pending_selection',
                    createdAt: new Date().toISOString(),
                    selectedMusicianId: null,
                    paymentStatus: 'pending'
                };
                await admin.firestore().collection('mediations').doc(mediationId).set(newMediation);
                medDoc = await admin.firestore().collection('mediations').doc(mediationId).get();
            }
            const medData = medDoc.data();
            
            // If not admin, the organizerEmail must match the database document to allow calling
            if (!isAdmin && medData && medData.organizerEmail !== organizerEmail) {
                throw new functions.https.HttpsError('permission-denied', 'Keine Berechtigung für diese Aktion.');
            }

            // Ensure event document exists if eventData was provided
            if (data.eventData && data.eventData.id) {
                try {
                    const evtDoc = await admin.firestore().collection('events').doc(data.eventData.id).get();
                    if (!evtDoc.exists) {
                        await admin.firestore().collection('events').doc(data.eventData.id).set(data.eventData);
                    }
                } catch (evtErr) {
                    console.warn("Could not save event in Cloud Function:", evtErr);
                }
            }
            // 2. Musiker-Details laden
            const musicians = [];
            for (const id of musicianIds) {
                const musDoc = await admin.firestore().collection('musicians').doc(id).get();
                if (musDoc.exists) {
                    musicians.push(musDoc.data());
                }
            }

            // 3. E-Mail-Inhalt generieren
            const recommendationLink = `${baseUrl}/#/recommendation/${mediationId}`;

            // Format date helper for email body
            const formatGermanDate = (dateStr) => {
                if (!dateStr) return '';
                const parts = dateStr.split('-');
                if (parts.length === 3) {
                    return `${parts[2]}.${parts[1]}.${parts[0]}`;
                }
                return dateStr;
            };

            const dateDisplay = eventDate ? ` am ${formatGermanDate(eventDate)}` : '';
            const mailSubject = subject || `Dein Event ist online! Hier ist unsere Musiker-Auswahl für Dein Event: ${eventName}${dateDisplay}`;
            const defaultMessage = `Hallo, wir haben eine passende Auswahl an Musikern für dein Event <strong>"${eventName}"</strong>${dateDisplay} zusammengestellt! Klicke auf den Button unten, um dir die Vorschläge anzusehen, Hörproben und Videos anzuhören und deinen Wunsch-Act direkt unverbindlich anzufragen.`;
            const messageHtml = customMessage ? customMessage.replace(/\n/g, '<br>') : defaultMessage;

            const emailHtml = `
                <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #fafafa;">
                    <div style="text-align: center; margin-bottom: 20px;">
                        <img src="https://gigconnact.de/discoball.png" alt="GigConnAct Logo" style="width: 70px; height: 70px; object-fit: contain;">
                    </div>
                    <h2 style="color: #2563eb; margin-top: 0; font-size: 1.4rem; text-align: center;">Deine Musiker-Vorschläge sind da! 🎵</h2>
                    <p>Hallo,</p>
                    <p>${messageHtml}</p>
                    
                    <p style="text-align: center; margin-top: 25px;">
                        <a href="${recommendationLink}" style="background: #2563eb; color: #fff; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold; display: inline-block; box-shadow: 0 4px 10px rgba(37,99,235,0.25);">Meine Vorschläge</a>
                    </p>
                    
                    <p style="font-size: 0.8rem; color: #718096; margin-top: 20px; text-align: center;">
                        Sollte der Button nicht funktionieren, kopiere bitte folgenden Link in deinen Browser:<br>
                        <a href="${recommendationLink}" style="color: #2563eb; word-break: break-all;">${recommendationLink}</a>
                    </p>
                    
                    <hr style="border: 0; border-top: 1px solid #e2e8f0; margin-top: 30px; margin-bottom: 15px;">
                    <p style="font-size: 0.8rem; color: #a0aec0; text-align: center;">GigConnAct<br>Deine Kontakte für Live-Musik und Events</p>
                </div>
            `;

            await sendEmail({ 
                to: organizerEmail, 
                subject: mailSubject, 
                html: emailHtml,
                headers: { 'Reply-To': 'info@gigconnact.de' } 
            });

            return { success: true };
        } catch (error) {
            console.error("Error in sendRecommendationList Cloud Function:", error);
            throw new functions.https.HttpsError('internal', error.message);
        }
    });

// Shared internal helper for releasing mediation contacts
async function releaseMediationContactsInternal(mediationId, musicianId = null) {
    const medRef = admin.firestore().collection('mediations').doc(mediationId);
    const medDoc = await medRef.get();
    if (!medDoc.exists) {
        throw new Error('Vermittlung nicht gefunden.');
    }
    const med = medDoc.data();

    const finalMusicianId = musicianId || med.selectedMusicianId;
    if (!finalMusicianId) {
        throw new Error('Kein Musiker ausgewählt.');
    }

    // Check if already completed and contacts released to avoid duplicate emails
    if (med.status === 'completed' && med.paymentStatus === 'paid' && med.contactsReleased === true) {
        console.log(`Mediation ${mediationId} is already completed and contacts released, skipping email sending.`);
        return;
    }

    // Load musician details
    const musDoc = await admin.firestore().collection('musicians').doc(finalMusicianId).get();
    if (!musDoc.exists) {
        throw new Error('Musiker-Profil nicht gefunden.');
    }
    const mus = musDoc.data();

    // Fetch musician user account for email/phone
    const musUserDoc = await admin.firestore().collection('users').doc(mus.creatorId).get();
    const musUser = musUserDoc.exists ? musUserDoc.data() : {};
    const musEmail = musUser.email || mus.email || '';
    const musPhone = musUser.phone || mus.phone || 'Nicht angegeben';
    const musName = mus.name || mus.title || '';

    // Update status to completed and set contactsReleased to true
    const updateData = {
        status: 'completed',
        selectedMusicianId: finalMusicianId,
        paymentStatus: (med.paymentStatus && med.paymentStatus !== 'pending') ? med.paymentStatus : 'paid',
        contactsReleased: true,
        completedAt: new Date().toISOString()
    };
    if (med.musicianStatuses) {
        updateData[`musicianStatuses.${finalMusicianId}`] = 'accepted';
    }
    await medRef.update(updateData);

    // Fetch event details for the email Kachel
    let eventData = null;
    let eventLocation = med.eventLocation || '';
    let formattedDate = '';
    let durationDisplay = '';
    let budgetDisplay = '';
    let techArr = [];

    if (med.eventDate) {
        const dateParts = med.eventDate.split('-');
        formattedDate = dateParts.length === 3 ? `${dateParts[2]}.${dateParts[1]}.${dateParts[0]}` : med.eventDate;
    }

    if (med.eventId) {
        const eventDoc = await admin.firestore().collection('events').doc(med.eventId).get();
        if (eventDoc.exists) {
            eventData = eventDoc.data();
            eventLocation = eventLocation || eventData.location || eventData.ort || '';
            
            // Duration
            const minDur = eventData.minDuration;
            const maxDur = eventData.maxDuration;
            if (minDur !== undefined && minDur !== null) {
                const minStr = String(minDur).replace('.', ',');
                if (maxDur !== undefined && maxDur !== null && maxDur !== minDur) {
                    const maxStr = String(maxDur).replace('.', ',');
                    durationDisplay = `${minStr} - ${maxStr} Stunden`;
                } else {
                    durationDisplay = `${minStr} Stunden`;
                }
            } else {
                let baseDur = String(eventData.duration || eventData.spieldauer || '2 - 4');
                baseDur = baseDur.replace(/ca\.\s*/gi, '').replace(/\s*Stunden\.?/gi, '').trim();
                durationDisplay = `${baseDur} Stunden`;
            }

            // Budget
            const minB = eventData.minBudget !== undefined ? eventData.minBudget : eventData.price;
            const maxB = eventData.maxBudget;
            if (minB !== undefined && minB !== null) {
                const minBStr = typeof minB === 'number' ? minB.toLocaleString('de-DE') : String(minB);
                if (maxB !== undefined && maxB !== null && maxB !== minB) {
                    const maxBStr = typeof maxB === 'number' ? maxB.toLocaleString('de-DE') : String(maxB);
                    budgetDisplay = `${minBStr} - ${maxBStr} €`;
                } else {
                    budgetDisplay = `${minBStr} €`;
                }
            } else {
                budgetDisplay = '0 - 5.000 €';
            }

            // Tech
            techArr = Array.isArray(eventData.technik) 
                ? eventData.technik 
                : (typeof eventData.technik === 'string' && eventData.technik.trim() !== '' ? eventData.technik.split(',').map(s => s.trim()) : []);
        }
    }

    const orgName = eventData ? (eventData.clientName || eventData.contactName || '') : '';
    const clientName = orgName ? orgName.trim().split(' ')[0] : 'Veranstalter';

    // Format musician profile details (10 criteria)
    const musTypeDisplay = mus.type || mus.musicianType || 'Nicht angegeben';
    const musLocationDisplay = mus.location || 'Nicht angegeben';
    const musRadiusDisplay = mus.radius ? `${mus.radius} km` : 'Nicht angegeben';
    const musGenresDisplay = (Array.isArray(mus.genres) ? mus.genres.join(', ') : (mus.genres || 'Nicht angegeben'));
    const musInstrumentsDisplay = (Array.isArray(mus.instruments) ? mus.instruments.join(', ') : (mus.instruments || 'Nicht angegeben'));
    
    let musDurationDisplay = 'Nicht angegeben';
    if (mus.minDuration !== undefined && mus.minDuration !== null) {
        const minStr = String(mus.minDuration).replace('.', ',');
        if (mus.maxDuration !== undefined && mus.maxDuration !== null && mus.maxDuration !== mus.minDuration) {
            const maxStr = String(mus.maxDuration).replace('.', ',');
            musDurationDisplay = `${minStr} - ${maxStr} Stunden`;
        } else {
            musDurationDisplay = `${minStr} Stunden`;
        }
    }

    let musPublikumDisplay = 'Nicht angegeben';
    if (mus.minPublikum !== undefined && mus.minPublikum !== null) {
        if (mus.maxPublikum !== undefined && mus.maxPublikum !== null) {
            musPublikumDisplay = `${mus.minPublikum} - ${mus.maxPublikum} Personen`;
        } else {
            musPublikumDisplay = `${mus.minPublikum} Personen`;
        }
    }

    const musTechArr = Array.isArray(mus.technik) ? mus.technik : (typeof mus.technik === 'string' && mus.technik.trim() !== '' ? mus.technik.split(',').map(s => s.trim()) : []);
    const musTechDisplay = musTechArr.length > 0 ? musTechArr.join(', ') : 'nach Vereinbarung';

    let musGageDisplay = 'Nicht angegeben';
    if (mus.minBudget !== undefined && mus.minBudget !== null) {
        const minBStr = typeof mus.minBudget === 'number' ? mus.minBudget.toLocaleString('de-DE') : String(mus.minBudget);
        if (mus.maxBudget !== undefined && mus.maxBudget !== null && mus.maxBudget !== mus.minBudget) {
            const maxBStr = typeof mus.maxBudget === 'number' ? mus.maxBudget.toLocaleString('de-DE') : String(mus.maxBudget);
            musGageDisplay = `${minBStr} - ${maxBStr} €`;
        } else {
            musGageDisplay = `ab ${minBStr} €`;
        }
    }

    let musAvailDisplay = 'Nicht angegeben';
    if (mus.availability) {
        if (Array.isArray(mus.availability)) {
            musAvailDisplay = mus.availability.join(', ');
        } else if (typeof mus.availability === 'object') {
            const days = [];
            const weekdays = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
            const weekdaysDe = ["Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag", "Sonntag"];
            weekdays.forEach((day, idx) => {
                if (mus.availability[day] && mus.availability[day].available) {
                    days.push(weekdaysDe[idx]);
                }
            });
            if (days.length > 0) {
                musAvailDisplay = days.join(', ');
            }
        }
    }

    // 1. Send email to Organizer
    const organizerSubject = `Vermittlung erfolgreich: Kontaktdaten von ${musName} für "${med.eventName}" 🎉`;
    const organizerHtml = `
        <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #fafafa;">
            <h2 style="color: #2563eb; margin-top: 0; font-size: 1.4rem;">Kontaktdaten freigeschaltet! 🎉</h2>
            <p>Hallo ${clientName},</p>
            <p>der von Dir ausgewählte Act "${musName}" hat Interesse bekundet, auf Deinem Event "${med.eventName}" zu spielen! Hier sind die Kontaktdaten, damit Ihr die weiteren Details direkt besprechen könnt:</p>
            
            <!-- MUSIKER-KACHEL MIT KONTAKTDATEN -->
            <div style="background: #ffffff; border: 1px solid #cbd5e1; border-radius: 12px; overflow: hidden; margin: 20px 0; box-shadow: 0 4px 10px rgba(0,0,0,0.05); text-align: left;">
                <div style="background: #2563eb; padding: 15px; color: #ffffff;">
                    <h3 style="margin: 0; font-size: 1.2rem; font-weight: bold; color: #ffffff;">${musName}</h3>
                </div>
                <div style="padding: 15px; font-size: 0.9rem; line-height: 1.5; color: #4a5568;">
                    <p style="margin: 6px 0;"><strong style="width: 140px; display: inline-block;">🎸 Act-Typ:</strong> ${musTypeDisplay}</p>
                    <p style="margin: 6px 0;"><strong style="width: 140px; display: inline-block;">📍 Standort:</strong> ${musLocationDisplay}</p>
                    <p style="margin: 6px 0;"><strong style="width: 140px; display: inline-block;">🚗 Reiseradius:</strong> ${musRadiusDisplay}</p>
                    <p style="margin: 6px 0;"><strong style="width: 140px; display: inline-block;">🎵 Genres:</strong> ${musGenresDisplay}</p>
                    <p style="margin: 6px 0;"><strong style="width: 140px; display: inline-block;">🎻 Instrumente:</strong> ${musInstrumentsDisplay}</p>
                    <p style="margin: 6px 0;"><strong style="width: 140px; display: inline-block;">⏱️ Spielzeit:</strong> ${musDurationDisplay}</p>
                    <p style="margin: 6px 0;"><strong style="width: 140px; display: inline-block;">👥 Publikum:</strong> ${musPublikumDisplay}</p>
                    <p style="margin: 6px 0;"><strong style="width: 140px; display: inline-block;">🎛️ Technik:</strong> ${musTechDisplay}</p>
                    <p style="margin: 6px 0;"><strong style="width: 140px; display: inline-block;">💰 Gage:</strong> ${musGageDisplay}</p>
                    <p style="margin: 6px 0;"><strong style="width: 140px; display: inline-block;">📅 Verfügbarkeit:</strong> ${musAvailDisplay}</p>
                    ${mus.description ? `<p style="margin: 6px 0; font-style: italic; color: #718096; border-top: 1px dashed #e2e8f0; padding-top: 8px;">"${mus.description}"</p>` : ''}
                    
                    <!-- KONTAKTDATEN -->
                    <div style="margin-top: 15px; padding-top: 15px; border-top: 2px solid #2563eb; background: rgba(37,99,235,0.03); padding: 12px; border-radius: 8px;">
                        <h4 style="margin: 0 0 8px 0; color: #2563eb; font-size: 1rem;">📞 Kontaktdaten des Musikers:</h4>
                        <p style="margin: 4px 0;"><strong>Name:</strong> ${musName}</p>
                        <p style="margin: 4px 0;"><strong>Telefon:</strong> ${musPhone}</p>
                        <p style="margin: 4px 0;"><strong>E-Mail:</strong> <a href="mailto:${musEmail}" style="color: #2563eb; font-weight: bold; text-decoration: none;">${musEmail}</a></p>
                    </div>
                </div>
            </div>
            
            <hr style="border: 0; border-top: 1px solid #e2e8f0; margin: 20px 0;">
            <div style="text-align: center; margin-top: 20px;">
                <img src="https://gigconnact.de/discoball.png" alt="GigConnAct Logo" style="width: 50px; height: 50px; object-fit: contain;">
            </div>
        </div>
    `;
    await sendEmail({ to: med.organizerEmail, subject: organizerSubject, html: organizerHtml, headers: { 'Reply-To': 'info@gigconnact.de' } });

    // 2. Send email to Musician
    const musicianSubject = `Vermittlung erfolgreich: Kontaktdaten des Veranstalters für "${med.eventName}" 🚀`;
    const musicianHtml = `
        <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #fafafa;">
            <h2 style="color: #7c3aed; margin-top: 0; font-size: 1.4rem; text-align: center;">Vermittlung erfolgreich! 🎉</h2>
            <p>Hallo ${musName},</p>
            <p>herzlichen Glückwunsch! Die Vermittlung für das Event <strong>"${med.eventName}"</strong> ist erfolgreich abgeschlossen. Bitte nimm zeitnah Kontakt mit dem Veranstalter auf:</p>
            
            <!-- EVENT-KACHEL MIT KONTAKTDATEN -->
            <div style="background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden; margin: 20px 0; box-shadow: 0 4px 10px rgba(0,0,0,0.05); text-align: left;">
                <div style="background: #7c3aed; padding: 15px; color: #ffffff;">
                    <h3 style="margin: 0; font-size: 1.2rem; font-weight: bold; color: #ffffff;">${med.eventName}</h3>
                </div>
                <div style="padding: 15px; font-size: 0.9rem; line-height: 1.5; color: #4a5568;">
                    <p style="margin: 6px 0;"><span style="font-size: 1.15rem; width: 30px; display: inline-block; text-align: center; vertical-align: middle; margin-right: 0.35rem;">🎉</span> ${eventData ? (eventData.type || eventData.eventType || 'Nicht angegeben') : 'Nicht angegeben'}</p>
                    <p style="margin: 6px 0;"><span style="font-size: 1.15rem; width: 30px; display: inline-block; text-align: center; vertical-align: middle; margin-right: 0.35rem;">📍</span> ${eventLocation}</p>
                    <p style="margin: 6px 0;"><span style="font-size: 1.15rem; width: 30px; display: inline-block; text-align: center; vertical-align: middle; margin-right: 0.35rem;">📅</span> ${formattedDate}</p>
                    <p style="margin: 6px 0;"><span style="font-size: 1.15rem; width: 30px; display: inline-block; text-align: center; vertical-align: middle; margin-right: 0.35rem;">🎸</span> ${eventData ? (Array.isArray(eventData.musicianTypes) ? eventData.musicianTypes.join(', ') : (eventData.musicianTypes || 'Nicht angegeben')) : 'Nicht angegeben'}</p>
                    <p style="margin: 6px 0;"><span style="font-size: 1.15rem; width: 30px; display: inline-block; text-align: center; vertical-align: middle; margin-right: 0.35rem;">🎵</span> ${eventData && eventData.genres ? (Array.isArray(eventData.genres) ? eventData.genres.join(', ') : eventData.genres) : 'Alle'}</p>
                    <p style="margin: 6px 0;"><span style="font-size: 1.15rem; width: 30px; display: inline-block; text-align: center; vertical-align: middle; margin-right: 0.35rem;">🎻</span> ${eventData && eventData.instruments ? (Array.isArray(eventData.instruments) ? eventData.instruments.join(', ') : eventData.instruments) : 'Nicht angegeben'}</p>
                    <p style="margin: 6px 0;"><span style="font-size: 1.15rem; width: 30px; display: inline-block; text-align: center; vertical-align: middle; margin-right: 0.35rem;">⏱️</span> ${durationDisplay}</p>
                    <p style="margin: 6px 0;"><span style="font-size: 1.15rem; width: 30px; display: inline-block; text-align: center; vertical-align: middle; margin-right: 0.35rem;">👥</span> ${eventData && eventData.minPublikum !== undefined && eventData.maxPublikum !== undefined ? `${eventData.minPublikum} - ${eventData.maxPublikum}+ Personen` : '0 - 500+ Personen'}</p>
                    <p style="margin: 6px 0;"><span style="font-size: 1.15rem; width: 30px; display: inline-block; text-align: center; vertical-align: middle; margin-right: 0.35rem;">🎛️</span> ${techArr.length > 0 ? techArr.join(', ') : 'nach Vereinbarung'}</p>
                    <p style="margin: 6px 0;"><span style="font-size: 1.15rem; width: 30px; display: inline-block; text-align: center; vertical-align: middle; margin-right: 0.35rem;">💰</span> ${budgetDisplay}</p>
                    ${eventData && eventData.description ? `<p style="margin: 6px 0; font-style: italic; color: #718096; border-top: 1px dashed #e2e8f0; padding-top: 8px;">"${eventData.description}"</p>` : ''}
                    
                    <!-- KONTAKTDATEN -->
                    <div style="margin-top: 15px; padding-top: 15px; border-top: 2px solid #7c3aed; background: rgba(124,58,237,0.03); padding: 12px; border-radius: 8px;">
                        <h4 style="margin: 0 0 8px 0; color: #7c3aed; font-size: 1rem;">📞 Kontaktdaten des Veranstalters:</h4>
                        <p style="margin: 4px 0;"><strong>Name:</strong> ${eventData ? (eventData.clientName || eventData.contactName || 'Nicht angegeben') : 'Nicht angegeben'}</p>
                        <p style="margin: 4px 0;"><strong>Telefon:</strong> ${eventData ? (eventData.clientPhone || eventData.phone || 'Nicht angegeben') : 'Nicht angegeben'}</p>
                        <p style="margin: 4px 0;"><strong>E-Mail:</strong> <a href="mailto:${eventData && eventData.clientEmail ? eventData.clientEmail : med.organizerEmail}" style="color: #7c3aed; font-weight: bold; text-decoration: none;">${eventData && eventData.clientEmail ? eventData.clientEmail : med.organizerEmail}</a></p>
                    </div>
                </div>
            </div>
            
            <p>Wir wünschen dir viel Erfolg bei diesem Gig!</p>
            <hr style="border: 0; border-top: 1px solid #e2e8f0; margin: 20px 0;">
            <div style="text-align: center; margin-top: 20px;">
                <img src="https://gigconnact.de/discoball.png" alt="GigConnAct Logo" style="width: 50px; height: 50px; object-fit: contain;">
            </div>
        </div>
    `;
    await sendEmail({ to: musEmail, subject: musicianSubject, html: musicianHtml, headers: { 'Reply-To': 'info@gigconnact.de' } });

    // 3. Send email to Admin
    const adminSubject = `[VERMITTLUNG ERFOLGREICH] ${med.eventName}`;
    const adminHtml = `
        <h3>Erfolgreiche Kontaktvermittlung!</h3>
        <p><strong>Event:</strong> ${med.eventName}</p>
        <p><strong>Veranstalter:</strong> ${med.organizerEmail}</p>
        <p><strong>Musiker:</strong> ${musName} (${musEmail})</p>
        <p><strong>Mediation ID:</strong> ${mediationId}</p>
    `;
    await sendEmail({ to: 'info@gigconnact.de', subject: adminSubject, html: adminHtml });
}

// HTTPS Callable for releasing mediation contacts (100% kostenlos)
exports.releaseMediationContacts = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .https.onCall(async (data, context) => {
        const { mediationId, musicianId } = data;
        if (!mediationId) {
            throw new functions.https.HttpsError('invalid-argument', 'Fehlende mediationId.');
        }

        try {
            await releaseMediationContactsInternal(mediationId, musicianId || null);
            return { success: true };
        } catch (error) {
            console.error("Error in releaseMediationContacts callable:", error);
            throw new functions.https.HttpsError('internal', error.message);
        }
    });

// HTTPS Callable for notifying when a musician declines a mediation request
exports.notifyMediationDeclined = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .https.onCall(async (data, context) => {
        const { mediationId } = data;
        if (!mediationId) {
            throw new functions.https.HttpsError('invalid-argument', 'Fehlende mediationId.');
        }

        try {
            const medDoc = await admin.firestore().collection('mediations').doc(mediationId).get();
            if (!medDoc.exists) {
                throw new functions.https.HttpsError('not-found', 'Vermittlung nicht gefunden.');
            }
            const med = medDoc.data();
            const subject = `Update zu deinen Musiker-Vorschlägen für: ${med.eventName} 🎵`;
            const recommendationLink = `${data.baseUrl || 'https://www.gigconnact.de'}/#/recommendation/${mediationId}`;

            const emailHtml = `
                <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #fafafa;">
                    <h2 style="color: #2563eb; margin-top: 0; font-size: 1.4rem;">Neues Update zu deiner Auswahl 🎵</h2>
                    <p>Hallo,</p>
                    <p>der von dir angefragte Act ist an dem gewünschten Termin leider doch nicht mehr verfügbar.</p>
                    <p>Kein Problem! Du kannst einfach einen anderen passenden Act aus deiner Vorschlagsliste auswählen und anfragen.</p>
                    
                    <p style="text-align: center; margin-top: 25px;">
                        <a href="${recommendationLink}" style="background: #2563eb; color: #fff; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold; display: inline-block;">Zurück zur Vorschlagsliste</a>
                    </p>
                    
                    <hr style="border: 0; border-top: 1px solid #e2e8f0; margin-top: 30px; margin-bottom: 15px;">
                    <p style="font-size: 0.8rem; color: #a0aec0; text-align: center;">GigConnAct<br>Deine Kontakte für Live-Musik und Events</p>
                </div>
            `;

            await sendEmail({ to: med.organizerEmail, subject: subject, html: emailHtml, headers: { 'Reply-To': 'info@gigconnact.de' } });

            // Send notification to Admin
            const adminSubject = `[VERMITTLUNG ABSAGE] Musiker hat abgesagt für: ${med.eventName}`;
            const adminHtml = `
                <p>Ein Musiker hat ein Vermittlungsangebot abgelehnt.</p>
                <p><strong>Event:</strong> ${med.eventName}</p>
                <p><strong>Veranstalter:</strong> ${med.organizerEmail}</p>
                <p><strong>Mediation ID:</strong> ${mediationId}</p>
            `;
            await sendEmail({ to: 'info@gigconnact.de', subject: adminSubject, html: adminHtml });

            return { success: true };
        } catch (error) {
            console.error("Error in notifyMediationDeclined:", error);
            throw new functions.https.HttpsError('internal', error.message);
        }
    });

// HTTPS Callable for Requesting a Musician Verbindlich (sent by Organizer)
exports.requestMusician = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .https.onCall(async (data, context) => {
        const { mediationId, musicianId, baseUrl } = data;
        if (!mediationId || !musicianId || !baseUrl) {
            throw new functions.https.HttpsError('invalid-argument', 'Fehlende Parameter.');
        }

        try {
            const medRef = admin.firestore().collection('mediations').doc(mediationId);
            const medDoc = await medRef.get();
            if (!medDoc.exists) {
                throw new functions.https.HttpsError('not-found', 'Vermittlung nicht gefunden.');
            }
            const med = medDoc.data();

            if (med.status === 'completed') {
                throw new functions.https.HttpsError('failed-precondition', 'Diese Vermittlung ist bereits abgeschlossen.');
            }

            const musDoc = await admin.firestore().collection('musicians').doc(musicianId).get();
            if (!musDoc.exists) {
                throw new functions.https.HttpsError('not-found', 'Musiker nicht gefunden.');
            }
            const mus = musDoc.data();

            // Fetch musician user details
            const musUserDoc = await admin.firestore().collection('users').doc(mus.creatorId).get();
            const musUser = musUserDoc.exists ? musUserDoc.data() : {};
            const musEmail = musUser.email || mus.email;
            const musName = mus.name || mus.title || 'Musiker';

            if (!musEmail) {
                throw new functions.https.HttpsError('failed-precondition', 'Keine E-Mail-Adresse für den Musiker hinterlegt.');
            }

            // Update mediation document
            const updateData = {
                status: 'pending_availability'
            };
            updateData[`musicianStatuses.${musicianId}`] = 'pending';
            await medRef.update(updateData);

            // Send email to musician
            const dateVal = med.eventDate || '';
            const dateParts = dateVal.split('-');
            const formattedDate = dateParts.length === 3 ? `${dateParts[2]}.${dateParts[1]}.${dateParts[0]}` : dateVal;
            const eventLocation = med.eventLocation || '';

            const responseLink = `${baseUrl}/#/mediation-response/${mediationId}?musicianId=${musicianId}`;
            const subject = `Vermittlungsanfrage für das Event: ${med.eventName}${eventLocation ? ` in ${eventLocation}` : ''}${formattedDate ? ` am ${formattedDate}` : ''}`;
            const emailHtml = `
                <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #fafafa;">
                    <div style="text-align: center; margin-bottom: 20px;">
                        <img src="https://gigconnact.de/discoball.png" alt="GigConnAct Logo" style="width: 70px; height: 70px; object-fit: contain;">
                    </div>
                    <h2 style="color: #7c3aed; margin-top: 0; font-size: 1.4rem; text-align: center;">Vermittlungsanfrage erhalten! 🚀</h2>
                    <p>Hallo ${musName},</p>
                    <p>herzlichen Glückwunsch! Du hast eine Vermittlungsanfrage für das Event <strong>"${med.eventName}"</strong>${eventLocation ? ` in <strong>${eventLocation}</strong>` : ''}${formattedDate ? ` am <strong>${formattedDate}</strong>` : ''} erhalten. Hinweis: Dies ist keine Buchungsanfrage. Der Veranstalter hat über GigConnAct-Vermittlungen Interesse bekundet, Deine Kontaktdaten zu erhalten. Möglicherweise erhalten weitere Musiker die gleiche Anfrage.</p>
                    
                    <p>Klicke auf den Button unten, um dir die Details anzusehen. Bei Interesse kannst Du dort kostenlos die Kontaktdaten des Veranstalters freischalten.</p>
                    
                    <p style="text-align: center; margin-top: 25px;">
                        <a href="${responseLink}" style="background: #7c3aed; color: #fff; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold; display: inline-block; box-shadow: 0 4px 10px rgba(124,58,237,0.25);">Zur Vermittlungsanfrage</a>
                    </p>
                    
                    <hr style="border: 0; border-top: 1px solid #e2e8f0; margin-top: 30px; margin-bottom: 15px;">
                    <p style="font-size: 0.8rem; color: #a0aec0; text-align: center;">GigConnAct<br>Deine Kontakte für Live-Musik und Events</p>
                </div>
            `;

            await sendEmail({ to: musEmail, subject: subject, html: emailHtml, headers: { 'Reply-To': 'info@gigconnact.de' } });

            // Notify Admin
            const adminSubject = `[VERMITTLUNG ANFRAGE] Musiker ${musName} wurde angefragt für: ${med.eventName}`;
            const adminHtml = `
                <p>Der Veranstalter hat eine unverbindliche Anfrage an einen Musiker gesendet.</p>
                <p><strong>Event:</strong> ${med.eventName}</p>
                <p><strong>Veranstalter:</strong> ${med.organizerEmail}</p>
                <p><strong>Musiker:</strong> ${musName} (${musEmail})</p>
                <p><strong>Mediation ID:</strong> ${mediationId}</p>
            `;
            await sendEmail({ to: 'info@gigconnact.de', subject: adminSubject, html: adminHtml });

            return { success: true };
        } catch (error) {
            console.error("Error in requestMusician callable:", error);
            throw new functions.https.HttpsError('internal', error.message);
        }
    });

// HTTPS Callable for Updating Musician Request Status (Declined, No Response)
exports.updateMediationMusicianStatus = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .https.onCall(async (data, context) => {
        const { mediationId, musicianId, status, baseUrl } = data;
        if (!mediationId || !musicianId || !status) {
            throw new functions.https.HttpsError('invalid-argument', 'Fehlende Parameter.');
        }

        try {
            const medRef = admin.firestore().collection('mediations').doc(mediationId);
            const medDoc = await medRef.get();
            if (!medDoc.exists) {
                throw new functions.https.HttpsError('not-found', 'Vermittlung nicht gefunden.');
            }
            const med = medDoc.data();

            const musDoc = await admin.firestore().collection('musicians').doc(musicianId).get();
            if (!musDoc.exists) {
                throw new functions.https.HttpsError('not-found', 'Musiker nicht gefunden.');
            }
            const mus = musDoc.data();
            const musName = mus.name || mus.title || 'Musiker';

            // Update status of this musician request
            const updateData = {};
            updateData[`musicianStatuses.${musicianId}`] = status;
            await medRef.update(updateData);

            const recLink = `${baseUrl || 'https://www.gigconnact.de'}/#/recommendation/${mediationId}`;

            let emailSubject = '';
            let emailHtml = '';

            if (status === 'declined') {
                emailSubject = `Absage zu deiner Musiker-Anfrage für: ${med.eventName} 🎵`;
                emailHtml = `
                    <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #fafafa;">
                        <h2 style="color: #ef4444; margin-top: 0; font-size: 1.4rem;">Absage erhalten 🤍</h2>
                        <p>Hallo,</p>
                        <p>der Act <strong>"${musName}"</strong> hat deine Buchungsanfrage für das Event <strong>"${med.eventName}"</strong> leider abgelehnt oder ist an dem Termin nicht mehr verfügbar.</p>
                        <p>Du kannst weiterhin andere Acts aus deiner Vorschlagsliste kontaktieren:</p>
                        <p style="text-align: center; margin-top: 25px;">
                            <a href="${recLink}" style="background: #2563eb; color: #fff; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold; display: inline-block;">Zurück zur Vorschlagsliste</a>
                        </p>
                        <hr style="border: 0; border-top: 1px solid #e2e8f0; margin-top: 30px; margin-bottom: 15px;">
                        <p style="font-size: 0.8rem; color: #a0aec0; text-align: center;">GigConnAct<br>Deine Kontakte für Live-Musik und Events</p>
                    </div>
                `;
            } else if (status === 'no_response') {
                emailSubject = `Keine Rückmeldung von Musiker für: ${med.eventName} ⏳`;
                emailHtml = `
                    <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #fafafa;">
                        <h2 style="color: #f59e0b; margin-top: 0; font-size: 1.4rem;">Keine Rückmeldung erhalten ⏳</h2>
                        <p>Hallo,</p>
                        <p>der Act <strong>"${musName}"</strong> hat leider nicht auf deine Buchungsanfrage geantwortet. Wir haben die Anfrage zurückgezogen.</p>
                        <p>Du kannst weiterhin andere Acts aus deiner Vorschlagsliste kontaktieren oder eine neue Suche starten:</p>
                        <p style="text-align: center; margin-top: 25px;">
                            <a href="${recLink}" style="background: #2563eb; color: #fff; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold; display: inline-block;">Zurück zur Vorschlagsliste</a>
                        </p>
                        <hr style="border: 0; border-top: 1px solid #e2e8f0; margin-top: 30px; margin-bottom: 15px;">
                        <p style="font-size: 0.8rem; color: #a0aec0; text-align: center;">GigConnAct<br>Deine Kontakte für Live-Musik und Events</p>
                    </div>
                `;
            }

            if (emailSubject && emailHtml) {
                await sendEmail({ to: med.organizerEmail, subject: emailSubject, html: emailHtml, headers: { 'Reply-To': 'info@gigconnact.de' } });
            }

            // Send notification to Admin
            const adminSubject = `[VERMITTLUNG STATUS] Musiker ${status.toUpperCase()} für: ${med.eventName}`;
            const adminHtml = `
                <p>Statusänderung für Musikeranfrage.</p>
                <p><strong>Event:</strong> ${med.eventName}</p>
                <p><strong>Veranstalter:</strong> ${med.organizerEmail}</p>
                <p><strong>Musiker:</strong> ${musName}</p>
                <p><strong>Neuer Status:</strong> ${status}</p>
                <p><strong>Mediation ID:</strong> ${mediationId}</p>
            `;
            await sendEmail({ to: 'info@gigconnact.de', subject: adminSubject, html: adminHtml });

            return { success: true };
        } catch (error) {
            console.error("Error in updateMediationMusicianStatus callable:", error);
            throw new functions.https.HttpsError('internal', error.message);
        }
    });

// HTTPS Callable for Requesting More Recommendations (sent by Organizer)
exports.requestMoreRecommendations = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .https.onCall(async (data, context) => {
        const { mediationId } = data;
        if (!mediationId) {
            throw new functions.https.HttpsError('invalid-argument', 'Fehlende mediationId.');
        }

        try {
            const medDoc = await admin.firestore().collection('mediations').doc(mediationId).get();
            if (!medDoc.exists) {
                throw new functions.https.HttpsError('not-found', 'Vermittlung nicht gefunden.');
            }
            const med = medDoc.data();

            const musicianIds = med.musicianIds || [];
            let latestMusicianNames = [];
            try {
                if (musicianIds.length > 0) {
                    const recentIds = musicianIds.slice(-5);
                    const docs = await Promise.all(
                        recentIds.map(id => admin.firestore().collection('musicians').doc(id).get())
                    );
                    latestMusicianNames = docs.filter(d => d.exists).map(d => d.data()?.name || d.id);
                }
            } catch (fetchErr) {
                console.warn("Could not fetch musician names for email:", fetchErr);
            }

            const proposalsUrl = `https://gigconnact.web.app/#/proposals?mediationId=${mediationId}`;
            const adminSubject = `[AUTOMATISCH ERGÄNZT] Weitere Musiker-Vorschläge für: ${med.eventName}`;
            const adminHtml = `
                <h3>Weitere Musiker-Vorschläge wurden automatisch hinzugefügt</h3>
                <p>Der Veranstalter von Event <strong>"${med.eventName}"</strong> (${med.organizerEmail || 'Keine E-Mail angegeben'}) hat auf <strong>„Weitere Vorschläge“</strong> geklickt.</p>
                <div style="background: #eff6ff; border-left: 4px solid #2563eb; padding: 12px 16px; border-radius: 4px; margin: 15px 0; color: #1e3a8a;">
                    <strong>Automatische Freischaltung erfolgt:</strong><br>
                    Das System hat automatisch die nächsten passenden Top-Ergebnis-Acts ermittelt und für den Veranstalter freigeschaltet. Du musst diese <u>nicht mehr manuell</u> heraussuchen oder hinzufügen.
                </div>
                ${latestMusicianNames.length > 0 ? `
                <p><strong>Zuletzt automatisch hinzugefügte Acts (bis zu 5):</strong><br>
                ${latestMusicianNames.join(', ')}</p>
                ` : ''}
                <p><strong>Gesamtanzahl vorgeschlagener Acts:</strong> ${musicianIds.length}</p>
                <p><strong>Mediation ID:</strong> ${mediationId}</p>
                <p style="margin-top: 25px;">
                    <a href="${proposalsUrl}" style="background: #2563eb; color: #ffffff; padding: 10px 20px; text-decoration: none; border-radius: 6px; font-weight: bold; display: inline-block;">Zur Vorschlagsseite</a>
                </p>
            `;
            await sendEmail({ to: 'info@gigconnact.de', subject: adminSubject, html: adminHtml });

            return { success: true };
        } catch (error) {
            console.error("Error in requestMoreRecommendations callable:", error);
            throw new functions.https.HttpsError('internal', error.message);
        }
    });

// HTTPS Callable for Sending Reminder Email to Musician
exports.sendMediationReminder = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .https.onCall(async (data, context) => {
        const { mediationId, musicianId, baseUrl } = data;
        if (!mediationId || !musicianId || !baseUrl) {
            throw new functions.https.HttpsError('invalid-argument', 'Fehlende Parameter.');
        }

        try {
            // 1. Fetch mediation details
            const medDoc = await admin.firestore().collection('mediations').doc(mediationId).get();
            if (!medDoc.exists) {
                throw new functions.https.HttpsError('not-found', 'Vermittlung nicht gefunden.');
            }
            const med = medDoc.data();

            // 2. Fetch musician details
            const musDoc = await admin.firestore().collection('musicians').doc(musicianId).get();
            if (!musDoc.exists) {
                throw new functions.https.HttpsError('not-found', 'Musiker nicht gefunden.');
            }
            const mus = musDoc.data();
            const musName = mus.name || mus.title || 'Musiker';
            const musEmail = mus.email || '';

            // 3. Resolve availability date formatting
            const dateVal = med.eventDate || '';
            const dateParts = dateVal.split('-');
            const formattedDate = dateParts.length === 3 ? `${dateParts[2]}.${dateParts[1]}.${dateParts[0]}` : dateVal;
            const eventLocation = med.eventLocation || '';

            const responseLink = `${baseUrl}/#/mediation-response/${mediationId}?musicianId=${musicianId}`;
            const subject = `Erinnerung: Vermittlungsanfrage für: ${med.eventName}`;
            
            const emailHtml = `
                <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #fafafa;">
                    <div style="text-align: center; margin-bottom: 20px;">
                        <img src="https://gigconnact.de/discoball.png" alt="GigConnAct Logo" style="width: 70px; height: 70px; object-fit: contain;">
                    </div>
                    <h2 style="color: #7c3aed; margin-top: 0; font-size: 1.4rem; text-align: center;">Erinnerung an Deine Vermittlungsanfrage! ⏰</h2>
                    <p>Hallo ${musName},</p>
                    <p>du hast eine ausstehende Vermittlungsanfrage für das Event <strong>"${med.eventName}"</strong>${eventLocation ? ` in <strong>${eventLocation}</strong>` : ''}${formattedDate ? ` am <strong>${formattedDate}</strong>` : ''} erhalten, auf die du noch nicht geantwortet hast.</p>
                    
                    <p>Der Veranstalter wartet auf Deine Rückmeldung. Bitte klicke auf den Button unten, um das Event anzusehen und verbindlich zuzusagen oder abzusagen.</p>
                    
                    <p style="text-align: center; margin-top: 25px;">
                        <a href="${responseLink}" style="background: #7c3aed; color: #fff; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold; display: inline-block; box-shadow: 0 4px 10px rgba(124,58,237,0.25);">Zur Vermittlungsanfrage</a>
                    </p>
                    
                    <hr style="border: 0; border-top: 1px solid #e2e8f0; margin-top: 30px; margin-bottom: 15px;">
                    <p style="font-size: 0.8rem; color: #a0aec0; text-align: center;">GigConnAct<br>Deine Kontakte für Live-Musik und Events</p>
                </div>
            `;

            await sendEmail({ to: musEmail, subject: subject, html: emailHtml, headers: { 'Reply-To': 'info@gigconnact.de' } });

            // Notify Admin
            const adminSubject = `[VERMITTLUNG REMINDER] Erinnerung gesendet an ${musName}`;
            const adminHtml = `
                <p>Es wurde eine automatische Erinnerung an den Musiker gesendet.</p>
                <p><strong>Event:</strong> ${med.eventName}</p>
                <p><strong>Musiker:</strong> ${musName} (${musEmail})</p>
                <p><strong>Mediation ID:</strong> ${mediationId}</p>
            `;
            await sendEmail({ to: 'info@gigconnact.de', subject: adminSubject, html: adminHtml });

            return { success: true };
        } catch (error) {
            console.error("Error in sendMediationReminder callable:", error);
            throw new functions.https.HttpsError('internal', error.message);
        }
    });

// ==========================================
// 4-Wöchige Erinnerung an Veranstalter für Vermittlungs-Events
// "In … Monaten ist Dein Event XY. Hast Du schon Deinen passenden Act gefunden?"
// ==========================================

function getTimeRemainingText(eventDateStr) {
    if (!eventDateStr) return 'einigen Monaten';
    const now = new Date();
    now.setHours(0, 0, 0, 0);
    const target = new Date(eventDateStr);
    target.setHours(0, 0, 0, 0);

    const diffMs = target.getTime() - now.getTime();
    if (diffMs <= 0) return 'Kürze';

    const diffDays = Math.ceil(diffMs / (1000 * 60 * 60 * 24));

    if (diffDays >= 60) {
        const months = Math.round(diffDays / 30.4375);
        return `${months} Monaten`;
    } else if (diffDays >= 30) {
        return '1 Monat';
    } else if (diffDays >= 14) {
        const weeks = Math.round(diffDays / 7);
        return `${weeks} Wochen`;
    } else if (diffDays >= 7) {
        return '1 Woche';
    } else {
        return 'wenigen Tagen';
    }
}

function formatEventDateGerman(dateStr) {
    if (!dateStr) return '';
    const parts = String(dateStr).split('-');
    if (parts.length === 3) {
        return `${parts[2]}.${parts[1]}.${parts[0]}`;
    }
    return dateStr;
}

async function sendMediationOrganizerRemindersInternal(options = {}) {
    const { force = false, targetMediationId = null } = options;
    const now = new Date();
    const FOUR_WEEKS_MS = 28 * 24 * 60 * 60 * 1000; // 28 Tage

    const results = {
        checked: 0,
        sent: 0,
        skipped: 0,
        details: [],
        errors: []
    };

    try {
        let query = admin.firestore().collection('mediations');
        if (targetMediationId) {
            query = query.where(admin.firestore.FieldPath.documentId(), '==', targetMediationId);
        }

        const snapshot = await query.get();
        if (snapshot.empty) {
            console.log("Keine Vermittlungen in der Datenbank gefunden.");
            return results;
        }

        for (const doc of snapshot.docs) {
            results.checked++;
            const med = doc.data();
            const medId = doc.id;

            try {
                // 1. Bereits abgeschlossene, bezahlte oder stornierte Vermittlungen überspringen
                const closedStatuses = ['completed', 'paid', 'expired', 'canceled', 'declined'];
                if (closedStatuses.includes(med.status)) {
                    results.skipped++;
                    continue;
                }
                if (med.paymentStatus === 'paid' || med.contactsReleased === true) {
                    results.skipped++;
                    continue;
                }

                // 2. Event-Details auflösen
                let eventDate = med.eventDate || null;
                let eventName = med.eventName || 'Dein Event';
                let clientName = med.clientName || med.contactName || null;
                let organizerEmail = med.organizerEmail || med.clientEmail || med.email || null;

                // Fallback: Event-Dokument laden, falls Felder in der Vermittlung fehlen
                if (med.eventId && (!eventDate || !organizerEmail || !clientName)) {
                    try {
                        const evtDoc = await admin.firestore().collection('events').doc(med.eventId).get();
                        if (evtDoc.exists) {
                            const evtData = evtDoc.data();
                            eventDate = eventDate || evtData.date || null;
                            eventName = eventName || evtData.name || evtData.title || 'Dein Event';
                            clientName = clientName || evtData.clientName || evtData.contactName || null;
                            organizerEmail = organizerEmail || evtData.clientEmail || evtData.email || null;
                        }
                    } catch (evtErr) {
                        console.warn(`Could not load event ${med.eventId} for mediation ${medId}:`, evtErr);
                    }
                }

                // Liegt das Event-Datum bereits in der Vergangenheit?
                if (eventDate) {
                    const evtDateTime = new Date(eventDate);
                    evtDateTime.setHours(23, 59, 59, 999);
                    if (evtDateTime < now) {
                        results.skipped++;
                        continue;
                    }
                }

                if (!organizerEmail || !organizerEmail.includes('@')) {
                    results.skipped++;
                    continue;
                }

                // 3. 4-Wochen-Intervall prüfen (28 Tage)
                const createdAtTime = med.createdAt ? new Date(med.createdAt).getTime() : 0;
                const lastReminderTime = med.lastOrganizerReminderAt ? new Date(med.lastOrganizerReminderAt).getTime() : 0;

                let isDue = false;
                if (force) {
                    isDue = true;
                } else if (lastReminderTime > 0) {
                    isDue = (now.getTime() - lastReminderTime) >= FOUR_WEEKS_MS;
                } else if (createdAtTime > 0) {
                    isDue = (now.getTime() - createdAtTime) >= FOUR_WEEKS_MS;
                }

                if (!isDue) {
                    results.skipped++;
                    continue;
                }

                // 4. E-Mail Inhalt generieren
                const timeRemainingText = getTimeRemainingText(eventDate);
                const eventDateFormatted = formatEventDateGerman(eventDate);
                const baseUrl = med.baseUrl || 'https://gigconnact.de';
                const recommendationLink = `${baseUrl}/#/recommendation/${medId}`;
                const subject = `In ${timeRemainingText} ist Dein Event "${eventName}". Hast Du schon Deinen passenden Act gefunden? 🎵`;

                const html = getMediationOrganizerReminderEmailHtml({
                    clientName: clientName,
                    eventName: eventName,
                    eventDateFormatted: eventDateFormatted,
                    timeRemainingText: timeRemainingText,
                    recommendationLink: recommendationLink
                });

                // 5. E-Mail versenden
                await sendEmail({
                    to: organizerEmail,
                    subject: subject,
                    html: html,
                    headers: { 'Reply-To': 'info@gigconnact.de' },
                    category: 'reminders'
                });

                // 6. Vermittlungs-Dokument aktualisieren
                await admin.firestore().collection('mediations').doc(medId).update({
                    lastOrganizerReminderAt: now.toISOString(),
                    organizerRemindersCount: admin.firestore.FieldValue.increment(1)
                });

                console.log(`Erinnerungsmail erfolgreich gesendet an ${organizerEmail} für Vermittlung ${medId} ("${eventName}")`);
                results.sent++;
                results.details.push({
                    mediationId: medId,
                    email: organizerEmail,
                    eventName: eventName,
                    timeRemainingText: timeRemainingText
                });

            } catch (itemErr) {
                console.error(`Fehler bei Vermittlung ${medId}:`, itemErr);
                results.errors.push({ mediationId: medId, error: itemErr.message });
            }
        }
    } catch (err) {
        console.error("sendMediationOrganizerRemindersInternal Fehler:", err);
        results.errors.push({ general: err.message });
    }

    return results;
}

// Täglicher automatischer Check um 10:00 Uhr Berliner Zeit
exports.dailyMediationOrganizerReminderCheck = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .pubsub.schedule('0 10 * * *')
    .timeZone('Europe/Berlin')
    .onRun(async (context) => {
        console.log("Starte täglichen Check für 4-wöchige Veranstalter-Erinnerungsmails...");
        const res = await sendMediationOrganizerRemindersInternal();
        console.log("Check abgeschlossen:", JSON.stringify(res));
        return null;
    });

// Callable Funktion für manuellen Trigger / Testen
exports.triggerMediationOrganizerReminders = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .https.onCall(async (data, context) => {
        let isAdmin = false;
        if (context.auth && context.auth.token && context.auth.token.email) {
            const adminEmails = ['info@gigconnact.de', 'gigconnact@gmail.com'];
            if (adminEmails.includes(context.auth.token.email)) {
                isAdmin = true;
            }
        }
        const force = Boolean(data && data.force && isAdmin);
        const targetMediationId = data && data.mediationId ? String(data.mediationId).trim() : null;

        const res = await sendMediationOrganizerRemindersInternal({ force, targetMediationId });
        return res;
    });

// ============================================================================
// AUTOMATED FEEDBACK SYSTEM: 1-WEEK MEDIATION & 3-MONTH PLATFORM
// ============================================================================

const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const THREE_MONTHS_MS = 90 * 24 * 60 * 60 * 1000;

async function sendMediationFeedbackEmailsInternal({ force = false, targetMediationId = null } = {}) {
    const results = { sent: 0, skipped: 0, errors: [], details: [] };
    const now = new Date();

    try {
        let query = admin.firestore().collection('mediations');
        if (targetMediationId) {
            query = query.where(admin.firestore.FieldPath.documentId(), '==', targetMediationId);
        } else {
            query = query.where('status', '==', 'completed');
        }

        const snapshot = await query.get();
        for (const doc of snapshot.docs) {
            const med = doc.data();
            const medId = doc.id;

            try {
                if (med.contactsReleased !== true) {
                    results.skipped++;
                    continue;
                }

                const completedAt = med.completedAt ? new Date(med.completedAt).getTime() : null;
                if (!completedAt && !force) {
                    results.skipped++;
                    continue;
                }

                const isDue = force || (completedAt && (now.getTime() - completedAt) >= ONE_WEEK_MS);
                if (!isDue) {
                    results.skipped++;
                    continue;
                }

                // Resolve Musician details
                let musName = 'Musiker';
                let musEmail = null;
                const musicianId = med.selectedMusicianId;
                if (musicianId) {
                    const musDoc = await admin.firestore().collection('musicians').doc(musicianId).get();
                    if (musDoc.exists) {
                        const musData = musDoc.data();
                        musName = musData.name || musName;
                        musEmail = musData.email || null;
                        if (musData.creatorId) {
                            const musUserDoc = await admin.firestore().collection('users').doc(musData.creatorId).get();
                            if (musUserDoc.exists) {
                                musEmail = musUserDoc.data().email || musEmail;
                            }
                        }
                    }
                }

                const orgEmail = med.clientEmail || med.email;
                const orgName = med.clientName || 'Veranstalter';
                const eventName = med.eventName || med.name || 'Dein Event';
                const baseUrl = med.baseUrl || 'https://gigconnact.de';

                let updatedDocFields = {};

                // 1. Send feedback mail to organizer (if not yet sent or forced)
                if (orgEmail && (!med.organizerFeedbackSentAt || force)) {
                    const orgHtml = getMediationFeedbackEmailHtml({
                        recipientName: orgName,
                        partnerName: musName,
                        eventName: eventName,
                        role: 'organizer',
                        mediationId: medId,
                        baseUrl: baseUrl
                    });

                    await sendEmail({
                        to: orgEmail,
                        subject: `Wie war der Kontakt mit ${musName}? Dein Feedback zu GigConnAct ⭐`,
                        html: orgHtml,
                        headers: { 'Reply-To': 'info@gigconnact.de' },
                        category: 'marketing'
                    });

                    updatedDocFields.organizerFeedbackSentAt = now.toISOString();
                    results.sent++;
                    results.details.push({ mediationId: medId, role: 'organizer', to: orgEmail });
                }

                // 2. Send feedback mail to musician (if not yet sent or forced)
                if (musEmail && (!med.musicianFeedbackSentAt || force)) {
                    const musHtml = getMediationFeedbackEmailHtml({
                        recipientName: musName,
                        partnerName: orgName,
                        eventName: eventName,
                        role: 'musician',
                        mediationId: medId,
                        baseUrl: baseUrl
                    });

                    await sendEmail({
                        to: musEmail,
                        subject: `Wie war der Kontakt mit ${orgName}? Dein Feedback zu GigConnAct ⭐`,
                        html: musHtml,
                        headers: { 'Reply-To': 'info@gigconnact.de' },
                        category: 'marketing'
                    });

                    updatedDocFields.musicianFeedbackSentAt = now.toISOString();
                    results.sent++;
                    results.details.push({ mediationId: medId, role: 'musician', to: musEmail });
                }

                if (Object.keys(updatedDocFields).length > 0) {
                    await doc.ref.update(updatedDocFields);
                }

            } catch (itemErr) {
                console.error(`Error processing mediation feedback for ${medId}:`, itemErr);
                results.errors.push({ mediationId: medId, error: itemErr.message });
            }
        }
    } catch (err) {
        console.error("sendMediationFeedbackEmailsInternal error:", err);
        results.errors.push({ general: err.message });
    }

    return results;
}

const PLATFORM_FEEDBACK_STAGES = [
    { id: '1w',  days: 7,   label: '1 Woche',   subject: '1 Woche GigConnAct – Wie war Dein Start? ⭐' },
    { id: '4w',  days: 28,  label: '4 Wochen',  subject: '4 Wochen GigConnAct – Wie läuft es bisher? ⭐' },
    { id: '3m',  days: 90,  label: '3 Monate',  subject: '3 Monate GigConnAct – Wie gefällt es Dir? ⭐' },
    { id: '6m',  days: 180, label: '6 Monate',  subject: '6 Monate GigConnAct – Wie gefällt es Dir? ⭐' },
    { id: '12m', days: 365, label: '12 Monate', subject: '1 Jahr GigConnAct – Dein Feedback zählt! ⭐' }
];
const DAY_MS_FEEDBACK = 24 * 60 * 60 * 1000;

async function sendPlatformFeedbackEmailsInternal({ force = false, targetUserId = null, stage: forcedStage = null } = {}) {
    const results = { sent: 0, skipped: 0, errors: [], details: [] };
    const now = new Date();
    const nowMs = now.getTime();

    try {
        let query = admin.firestore().collection('users');
        if (targetUserId) {
            query = query.where(admin.firestore.FieldPath.documentId(), '==', targetUserId);
        }

        const snapshot = await query.get();
        for (const doc of snapshot.docs) {
            const u = doc.data();
            const userId = doc.id;

            try {
                if (!u.email || isAdminEmail(u.email)) {
                    results.skipped++;
                    continue;
                }

                // Gelöschte, deaktivierte oder abgemeldete Nutzer niemals anschreiben
                if (
                    u.deleted === true ||
                    u.isDeleted === true ||
                    u.accountDeleted === true ||
                    u.disabled === true ||
                    u.unsubscribed === true ||
                    String(u.status || '').toLowerCase() === 'deleted'
                ) {
                    results.skipped++;
                    continue;
                }

                // Gegen Firebase Auth verifizieren: Nur wenn der Account noch aktiv existiert
                let authUser = null;
                try {
                    authUser = await admin.auth().getUser(userId);
                } catch (uidErr) {
                    try {
                        authUser = await admin.auth().getUserByEmail(String(u.email).trim().toLowerCase());
                    } catch (emailErr) {
                        authUser = null;
                    }
                }
                if (!authUser || authUser.disabled === true) {
                    console.log(`[platformFeedback] Überspringe gelöschten/deaktivierten Account: ${userId} (${u.email})`);
                    results.skipped++;
                    continue;
                }

                // Parse createdAt
                let createdAtMs = null;
                if (u.createdAt) {
                    if (typeof u.createdAt.toDate === 'function') {
                        createdAtMs = u.createdAt.toDate().getTime();
                    } else if (typeof u.createdAt === 'string') {
                        createdAtMs = new Date(u.createdAt).getTime();
                    } else if (typeof u.createdAt === 'number') {
                        createdAtMs = u.createdAt;
                    }
                }

                if (!createdAtMs && !force) {
                    results.skipped++;
                    continue;
                }

                // Track sent stages (preserve legacy platformFeedbackSentAt as 3m)
                const sentStages = (u.platformFeedbackSentStages && typeof u.platformFeedbackSentStages === 'object')
                    ? { ...u.platformFeedbackSentStages }
                    : {};
                if (u.platformFeedbackSentAt && !sentStages['3m']) {
                    sentStages['3m'] = u.platformFeedbackSentAt;
                }

                let targetStageObj = null;
                const skippedPastIds = [];

                if (force) {
                    targetStageObj = PLATFORM_FEEDBACK_STAGES.find(s => s.id === forcedStage) || PLATFORM_FEEDBACK_STAGES[0];
                } else {
                    const ageMs = nowMs - createdAtMs;
                    const dueStages = PLATFORM_FEEDBACK_STAGES.filter(s => ageMs >= s.days * DAY_MS_FEEDBACK);
                    if (dueStages.length === 0) {
                        results.skipped++;
                        continue;
                    }
                    const latestDue = dueStages[dueStages.length - 1];
                    if (sentStages[latestDue.id]) {
                        results.skipped++;
                        continue;
                    }
                    targetStageObj = latestDue;
                    for (const s of dueStages) {
                        if (s.id !== latestDue.id && !sentStages[s.id]) {
                            skippedPastIds.push(s.id);
                        }
                    }
                }

                const recipientName = u.firstName || u.name || (u.role === 'organizer' ? 'Veranstalter' : 'Musiker');
                const html = getPlatformFeedbackEmailHtml({
                    recipientName: recipientName,
                    role: u.role || 'musician',
                    userId: userId,
                    stage: targetStageObj.id,
                    baseUrl: 'https://gigconnact.de'
                });

                // sendEmail() spiegelt die Nachricht automatisch auch in das GigConnAct-Postfach (chat_gigconnact_<uid>)
                await sendEmail({
                    to: u.email,
                    subject: targetStageObj.subject,
                    html: html,
                    headers: { 'Reply-To': 'info@gigconnact.de' },
                    category: 'marketing'
                });

                const isoNow = now.toISOString();
                sentStages[targetStageObj.id] = isoNow;
                for (const pastId of skippedPastIds) {
                    sentStages[pastId] = `skipped_past_${isoNow}`;
                }

                await doc.ref.update({
                    platformFeedbackSentStages: sentStages,
                    platformFeedbackSentAt: isoNow,
                    platformFeedbackLastStage: targetStageObj.id
                });

                results.sent++;
                results.details.push({ userId: userId, email: u.email, stage: targetStageObj.id });

            } catch (userErr) {
                console.error(`Error processing platform feedback for user ${userId}:`, userErr);
                results.errors.push({ userId: userId, error: userErr.message });
            }
        }
    } catch (err) {
        console.error("sendPlatformFeedbackEmailsInternal error:", err);
        results.errors.push({ general: err.message });
    }

    return results;
}

// 1. Täglicher Check für 1-wöchige Vermittlungs-Feedbacks (11:00 Uhr Berliner Zeit)
exports.dailyMediationFeedbackCheck = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .pubsub.schedule('0 11 * * *')
    .timeZone('Europe/Berlin')
    .onRun(async (context) => {
        console.log("Starte täglichen Check für 1-wöchige Vermittlungs-Feedback-Mails...");
        const res = await sendMediationFeedbackEmailsInternal();
        console.log("Mediation Feedback Check abgeschlossen:", JSON.stringify(res));
        return null;
    });

// 2. Täglicher Check für Plattform-Feedbacks (1w, 4w, 3m, 6m, 12m nach Registrierung – 12:00 Uhr Berliner Zeit)
exports.dailyPlatformFeedbackCheck = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .pubsub.schedule('0 12 * * *')
    .timeZone('Europe/Berlin')
    .onRun(async (context) => {
        console.log("Starte täglichen Check für Plattform-Feedback-Mails (1w, 4w, 3m, 6m, 12m)...");
        const res = await sendPlatformFeedbackEmailsInternal();
        console.log("Platform Feedback Check abgeschlossen:", JSON.stringify(res));
        return null;
    });

// Callables für manuelle Aufrufe / Tests
exports.triggerMediationFeedback = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .https.onCall(async (data, context) => {
        let isAdmin = false;
        if (context.auth && context.auth.token && context.auth.token.email) {
            const adminEmails = ['info@gigconnact.de', 'gigconnact@gmail.com'];
            if (adminEmails.includes(context.auth.token.email)) isAdmin = true;
        }
        const force = Boolean(data && data.force && isAdmin);
        const targetMediationId = data && data.mediationId ? String(data.mediationId).trim() : null;
        return await sendMediationFeedbackEmailsInternal({ force, targetMediationId });
    });

exports.triggerPlatformFeedback = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .https.onCall(async (data, context) => {
        let isAdmin = false;
        if (context.auth && context.auth.token && context.auth.token.email) {
            const adminEmails = ['info@gigconnact.de', 'gigconnact@gmail.com'];
            if (adminEmails.includes(context.auth.token.email)) isAdmin = true;
        }
        const force = Boolean(data && data.force && isAdmin);
        const targetUserId = data && data.userId ? String(data.userId).trim() : null;
        const stage = data && data.stage ? String(data.stage).trim() : null;
        return await sendPlatformFeedbackEmailsInternal({ force, targetUserId, stage });
    });

// Sofortige E-Mail-Weiterleitung jedes abgegebenen Feedbacks an info@gigconnact.de
exports.onFeedbackCreated = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .firestore.document('feedbacks/{feedbackId}')
    .onCreate(async (snap, context) => {
        const fb = snap.data() || {};
        const feedbackId = context.params.feedbackId;
        const stars = Number(fb.stars || 0);
        const starIcons = stars > 0 ? '★'.repeat(stars) + '☆'.repeat(Math.max(0, 5 - stars)) : 'Keine Sterne';
        const comment = (fb.comment || '').trim();
        const typeLabel = fb.type === 'mediation' ? 'Vermittlungs-Feedback' : 'Plattform-Feedback';
        const stageMap = {
            '1w': '1 Woche',
            '4w': '4 Wochen',
            '3m': '3 Monate',
            '6m': '6 Monate',
            '12m': '12 Monate'
        };
        const stageLabel = fb.stage ? (stageMap[fb.stage] || fb.stage) : null;

        let userName = fb.authorName || '';
        let userEmail = fb.authorEmail || '';
        let userRole = fb.role || '';
        const lookupUid = fb.authorUid || fb.targetUserId;

        if (lookupUid && (!userName || !userEmail)) {
            try {
                const uDoc = await admin.firestore().collection('users').doc(String(lookupUid)).get();
                if (uDoc.exists) {
                    const uData = uDoc.data() || {};
                    if (!userName) userName = uData.firstName || uData.name || uData.bandName || '';
                    if (!userEmail) userEmail = uData.email || '';
                    if (!userRole) userRole = uData.role || '';
                }
            } catch (e) {
                console.warn('onFeedbackCreated user lookup error:', e.message);
            }
        }

        const roleLabel = userRole === 'organizer' ? 'Veranstalter' : (userRole === 'musician' ? 'Musiker' : (userRole || 'Unbekannt'));
        const subject = `Neues ${typeLabel}${stageLabel ? ` (${stageLabel})` : ''}: ${stars}/5 ★${userName ? ` – ${userName}` : ''}`;

        const html = `
            <div style="font-family: Arial, Helvetica, sans-serif; padding: 24px; color: #1e293b; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 14px; background: #f8fafc;">
                <h2 style="margin-top: 0; color: #6d28d9; font-size: 1.25rem;">Neues ${typeLabel} eingegangen</h2>
                <div style="background: #ffffff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 18px; margin: 16px 0;">
                    <p style="margin: 0 0 10px; font-size: 1.2rem; color: #d97706; font-weight: 800;">${starIcons} (${stars} / 5)</p>
                    <table style="width: 100%; border-collapse: collapse; font-size: 0.92rem; color: #334155;">
                        <tr><td style="padding: 4px 0; font-weight: 700; width: 130px;">Typ:</td><td>${typeLabel}${stageLabel ? ` (${stageLabel})` : ''}</td></tr>
                        <tr><td style="padding: 4px 0; font-weight: 700;">Nutzer:</td><td>${userName || 'Unbekannt'} (${roleLabel})</td></tr>
                        <tr><td style="padding: 4px 0; font-weight: 700;">E-Mail:</td><td>${userEmail ? `<a href="mailto:${userEmail}" style="color: #6d28d9;">${userEmail}</a>` : 'Nicht angegeben'}</td></tr>
                        ${fb.mediationId ? `<tr><td style="padding: 4px 0; font-weight: 700;">Vermittlung-ID:</td><td>${fb.mediationId}</td></tr>` : ''}
                        <tr><td style="padding: 4px 0; font-weight: 700;">Feedback-ID:</td><td style="color: #64748b; font-size: 0.82rem;">${feedbackId}</td></tr>
                    </table>
                    <div style="margin-top: 14px; padding: 12px 14px; border-radius: 8px; background: #f1f5f9; color: #0f172a; font-size: 0.94rem; line-height: 1.5; white-space: pre-wrap;">
                        ${comment ? comment.replace(/</g, '&lt;').replace(/>/g, '&gt;') : '<em style="color:#64748b;">(Kein zusätzlicher Freitext angegeben)</em>'}
                    </div>
                </div>
                <p style="font-size: 0.8rem; color: #64748b; margin: 0;">
                    ${userEmail ? 'Du kannst direkt auf diese E-Mail antworten, um dem Nutzer zu schreiben.' : 'Automatische Benachrichtigung von GigConnAct.'}
                </p>
            </div>
        `;

        await sendEmail({
            to: 'info@gigconnact.de',
            subject,
            html,
            headers: userEmail ? { 'Reply-To': userEmail } : {},
            skipMirror: true
        });
        return null;
    });

// Permanent deletion of market item (event or musician) with full Admin SDK privileges
exports.deleteMarketItemPermanently = functions
    .region('europe-west3')
    .https.onCall(async (data, context) => {
        if (!context.auth) {
            throw new functions.https.HttpsError('unauthenticated', 'Nutzer muss angemeldet sein.');
        }

        const type = data && data.type; // 'events' or 'musicians'
        const id = data && data.id ? String(data.id).trim() : null;

        if (!type || !id || (type !== 'events' && type !== 'musicians')) {
            throw new functions.https.HttpsError('invalid-argument', 'Gültiger Typ (events/musicians) und ID sind erforderlich.');
        }

        const adminEmails = ['info@gigconnact.de', 'gigconnact@gmail.com'];
        const userEmail = (context.auth.token?.email || '').toLowerCase();
        const userId = context.auth.uid;
        const isAdmin = adminEmails.includes(userEmail);

        const collectionRef = admin.firestore().collection(type);
        const docRef = collectionRef.doc(id);
        const docSnap = await docRef.get();

        if (docSnap.exists) {
            const docData = docSnap.data();
            const creatorId = docData.creatorId;
            const email = (docData.email || docData.clientEmail || '').toLowerCase();
            const isOwner = (creatorId && creatorId === userId) || (email && email === userEmail);

            if (!isAdmin && !isOwner) {
                throw new functions.https.HttpsError('permission-denied', 'Keine Berechtigung zum Löschen dieses Eintrags.');
            }

            // Permanently delete main document
            await docRef.delete();
            console.log(`[deleteMarketItemPermanently] Gelöscht: ${type}/${id}`);
        } else {
            // Even if document not found in direct doc lookup, try deleting by id
            await docRef.delete().catch(() => {});
        }

        const batch = admin.firestore().batch();
        let batchCount = 0;

        if (type === 'events') {
            // Also delete duplicate suffixes if agency event
            const parts = id.split('_');
            const isAgencyDup = parts.length === 4 && parts[0] === 'evt' && parts[1] === 'agency';
            const basePrefix = isAgencyDup ? (parts[0] + '_' + parts[1] + '_' + parts[2]) : null;

            if (basePrefix) {
                const subDoc0 = collectionRef.doc(basePrefix + '_0');
                const subDoc1 = collectionRef.doc(basePrefix + '_1');
                batch.delete(subDoc0);
                batch.delete(subDoc1);
                batchCount += 2;
            }

            // Clean up mediations pointing to this event
            const medSnap = await admin.firestore().collection('mediations').where('eventId', '==', id).get().catch(() => null);
            if (medSnap && !medSnap.empty) {
                medSnap.forEach(d => {
                    batch.delete(d.ref);
                    batchCount++;
                });
            }
            // Direct mediations doc by id if exists
            const directMed = admin.firestore().collection('mediations').doc(id);
            batch.delete(directMed);
            batchCount++;

            // Clean up interests pointing to this event
            const intSnap = await admin.firestore().collection('interests').where('eventId', '==', id).get().catch(() => null);
            if (intSnap && !intSnap.empty) {
                intSnap.forEach(d => {
                    batch.delete(d.ref);
                    batchCount++;
                });
            }
        } else if (type === 'musicians') {
            // Clean up interests pointing to this musician
            const intSnap = await admin.firestore().collection('interests').where('musicianId', '==', id).get().catch(() => null);
            if (intSnap && !intSnap.empty) {
                intSnap.forEach(d => {
                    batch.delete(d.ref);
                    batchCount++;
                });
            }
        }

        if (batchCount > 0) {
            await batch.commit().catch(e => console.warn("[deleteMarketItemPermanently] Batch cleanup error:", e));
        }

        return { success: true, id, type };
    });

// Helper cleanup logic for market items (only strictly deleted items)
async function executeMarketItemsCleanupInternal() {
    let deletedCount = 0;
    const db = admin.firestore();

    // 1. Query any events marked deleted
    const evtSnap = await db.collection('events').get();
    for (const doc of evtSnap.docs) {
        const d = doc.data();
        const isDeleted = d.isDeleted === true || d.deleted === true || d.status === 'deleted';
        if (isDeleted) {
            console.log(`[cleanup] Deleting soft-deleted event ${doc.id}: ${d.name}`);
            await doc.ref.delete().catch(() => {});
            deletedCount++;
        }
    }

    // 2. Query any musicians marked deleted
    const musSnap = await db.collection('musicians').get();
    for (const doc of musSnap.docs) {
        const d = doc.data();
        const isDeleted = d.isDeleted === true || d.deleted === true || d.status === 'deleted';
        if (isDeleted) {
            console.log(`[cleanup] Deleting soft-deleted musician ${doc.id}: ${d.name}`);
            await doc.ref.delete().catch(() => {});
            deletedCount++;
        }
    }

    // 3. Query mediations: delete expired or stale mediations whose events are deleted
    const medSnap = await db.collection('mediations').get();
    const staleMedIds = ['T8lis9eFEdiia3FXpYCu', 'med_1789803827253_310', 'med_1790010881269_868', 'med_1788530568793_639'];
    for (const doc of medSnap.docs) {
        const d = doc.data();
        const isDeleted = d.isDeleted === true || d.deleted === true || d.status === 'deleted' || d.status === 'expired';
        const isStale = staleMedIds.includes(doc.id) || (d.eventId && staleMedIds.includes(d.eventId));
        if (isDeleted || isStale) {
            console.log(`[cleanup] Deleting expired/stale mediation ${doc.id}: ${d.eventName}`);
            await doc.ref.delete().catch(() => {});
            deletedCount++;
            continue;
        }

        // Also check if eventId points to a non-existent event
        if (d.eventId) {
            try {
                const evDoc = await db.collection('events').doc(d.eventId).get();
                if (!evDoc.exists) {
                    console.log(`[cleanup] Deleting orphaned mediation ${doc.id} (event ${d.eventId} not found): ${d.eventName}`);
                    await doc.ref.delete().catch(() => {});
                    deletedCount++;
                }
            } catch (err) {}
        }
    }

    return { success: true, deletedCount };
}

// Callable cleanup
exports.cleanupTestAndDeletedMarketItems = functions
    .region('europe-west3')
    .https.onCall(async (data, context) => {
        return await executeMarketItemsCleanupInternal();
    });

// HTTP trigger for direct execution
exports.cleanupMarketItemsHttp = functions
    .region('europe-west3')
    .https.onRequest(async (req, res) => {
        const key = req.query.key || (req.body && req.body.key);
        if (key !== 'gigconnact_clean_2026') {
            res.status(403).send('Forbidden');
            return;
        }
        const result = await executeMarketItemsCleanupInternal();
        res.json(result);
    });

// RESTORE: Restore user musician profiles
exports.restoreMusicianProfilesHttp = functions
    .region('europe-west3')
    .https.onRequest(async (req, res) => {
        const key = req.query.key || (req.body && req.body.key);
        if (key !== 'gigconnact_clean_2026') {
            res.status(403).send('Forbidden');
            return;
        }

        const db = admin.firestore();
        const p1 = {
            id: 'mus_xXg9iF4oHpOrQnuJzHX3kk7F1Yg1',
            creatorId: 'xXg9iF4oHpOrQnuJzHX3kk7F1Yg1',
            email: 'vibulan22@gmail.com',
            name: 'MIAMI PINK',
            contactName: 'Vibulan',
            type: 'Band',
            genres: ['Pop', 'Rock', 'Charts', 'Party'],
            instruments: ['Gesang', 'Gitarre', 'Bass', 'Schlagzeug', 'Keyboard'],
            location: 'Köln',
            locations: ['Köln (50667)'],
            radius: 100,
            minBudget: 500,
            maxBudget: 2500,
            minPublikum: 50,
            maxPublikum: 500,
            minDuration: 1,
            maxDuration: 5,
            description: 'MIAMI PINK - Die energiegeladene Live-Band für unvergessliche Events und Partys.',
            photos: [],
            videos: [],
            audio: [],
            socialLinks: { spotify: '', youtube: '', instagram: '' },
            isActive: true,
            favorites: [],
            createdAt: new Date().toISOString()
        };

        const p2 = {
            id: 'mus_1790014503357_43',
            creatorId: 'xXg9iF4oHpOrQnuJzHX3kk7F1Yg1',
            email: 'vibulan22@gmail.com',
            name: 'Schlechte Band',
            contactName: 'Vibulan',
            type: 'Band',
            genres: ['Rock', 'Punk', 'Alternative'],
            instruments: ['Gesang', 'E-Gitarre', 'Bass', 'Schlagzeug'],
            location: 'Köln',
            locations: ['Köln (50667)'],
            radius: 100,
            minBudget: 300,
            maxBudget: 1500,
            minPublikum: 20,
            maxPublikum: 300,
            minDuration: 1,
            maxDuration: 4,
            description: 'Schlechte Band - Ehrlicher, lauter und mitreißender Punk & Rock.',
            photos: [],
            videos: [],
            audio: [],
            socialLinks: { spotify: '', youtube: '', instagram: '' },
            isActive: true,
            favorites: [],
            createdAt: new Date().toISOString()
        };

        await db.collection('musicians').doc(p1.id).set(p1, { merge: true });
        await db.collection('musicians').doc(p2.id).set(p2, { merge: true });
        await db.collection('users').doc('xXg9iF4oHpOrQnuJzHX3kk7F1Yg1').update({
            profileId: p1.id
        }).catch(() => {});

        res.json({ success: true, message: 'Musician profiles restored successfully', profiles: [p1.id, p2.id] });
    });

// ==========================================
// Musician -> Organizer Inquiry (ohne Account)
// ==========================================
exports.requestOrganizer = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .https.onCall(async (data, context) => {
        const { mediationId, eventId, musicianData, baseUrl } = data || {};
        if (!mediationId || !eventId || !musicianData) {
            throw new functions.https.HttpsError('invalid-argument', 'Fehlende Parameter für die Anfrage.');
        }

        const cleanBaseUrl = (baseUrl && (baseUrl.startsWith('http://localhost') || baseUrl.startsWith('http://127.0.0.1') || baseUrl.startsWith('https://')))
            ? baseUrl.replace(/\/$/, '')
            : 'https://www.gigconnact.de';

        try {
            const db = admin.firestore();
            const evtDoc = await db.collection('events').doc(eventId).get();
            if (!evtDoc.exists) {
                throw new functions.https.HttpsError('not-found', 'Event wurde nicht gefunden.');
            }
            const evt = evtDoc.data();

            // Resolve organizer email & details (support both direct events and agency events)
            let orgEmail = evt.clientEmail || evt.email || null;
            let orgName = evt.clientName || evt.contactName || 'Veranstalter';
            let orgPhone = evt.clientPhone || evt.phone || '';

            if ((!orgEmail || orgEmail === 'info@gigconnact.de') && evt.creatorId) {
                const uDoc = await db.collection('users').doc(evt.creatorId).get().catch(() => null);
                if (uDoc && uDoc.exists) {
                    const uData = uDoc.data();
                    if (uData.email && (!orgEmail || orgEmail === 'info@gigconnact.de')) orgEmail = uData.email;
                    if (!orgName || orgName === 'GigConnAct Team') orgName = `${uData.firstName || ''} ${uData.lastName || ''}`.trim() || orgName;
                    if (!orgPhone) orgPhone = uData.phone || '';
                }
            }

            if (!orgEmail) {
                throw new functions.https.HttpsError('failed-precondition', 'Keine E-Mail-Adresse für den Veranstalter hinterlegt.');
            }

            const eventName = evt.name || evt.title || 'Dein Event';
            const eventDate = evt.date || (Array.isArray(evt.dates) && evt.dates[0]) || '';
            const eventLocation = evt.location || (Array.isArray(evt.locations) && evt.locations[0]) || '';

            const medRecord = {
                id: mediationId,
                direction: 'musician_to_organizer',
                eventId: eventId,
                eventName: eventName,
                eventDate: eventDate,
                eventLocation: eventLocation,
                organizerEmail: orgEmail,
                organizerName: orgName,
                organizerPhone: orgPhone,
                musicianData: musicianData,
                musicianName: musicianData.bandName || musicianData.name || 'Musiker',
                musicianContactName: musicianData.contactName || '',
                musicianEmail: musicianData.email || '',
                musicianPhone: musicianData.phone || '',
                status: 'pending_organizer_response',
                paymentStatus: 'free',
                createdAt: new Date().toISOString()
            };

            await db.collection('mediations').doc(mediationId).set(medRecord, { merge: true });

            const responseLink = `${cleanBaseUrl}/#/organizer-inquiry-response/${mediationId}`;
            const genresStr = Array.isArray(musicianData.genres) ? musicianData.genres.join(', ') : (musicianData.genres || 'Keine Angabe');
            const typesStr = Array.isArray(musicianData.musicianTypes) ? musicianData.musicianTypes.join(', ') : (musicianData.musicianType || 'Musiker');
            const gageStr = (musicianData.minBudget !== undefined && musicianData.maxBudget !== undefined)
                ? `${musicianData.minBudget} – ${musicianData.maxBudget} €`
                : 'Nach Vereinbarung';

            const subject = `Neue Musiker-Anfrage für dein Event: ${eventName} 🎸`;
            const emailHtml = `
                <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #fafafa;">
                    <div style="text-align: center; margin-bottom: 20px;">
                        <img src="https://gigconnact.de/discoball.png" alt="GigConnAct Logo" style="width: 70px; height: 70px; object-fit: contain;">
                    </div>
                    <h2 style="color: #2563eb; margin-top: 0; font-size: 1.4rem; text-align: center;">Neue Musiker-Anfrage erhalten! 🎵</h2>
                    <p>Hallo ${orgName},</p>
                    <p>ein Musiker/Act hat Interesse an deinem Event <strong>"${eventName}"</strong>${eventLocation ? ` in <strong>${eventLocation}</strong>` : ''} bekundet und dir eine Anfrage über GigConnAct gesendet:</p>
                    <div style="background: #ffffff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 14px 16px; margin: 16px 0; font-size: 0.92rem; line-height: 1.55;">
                        <div><strong>Act:</strong> ${medRecord.musicianName}</div>
                        <div><strong>Typ:</strong> ${typesStr}</div>
                        <div><strong>Standort:</strong> ${musicianData.location || 'Keine Angabe'}</div>
                        <div><strong>Genres:</strong> ${genresStr}</div>
                        <div><strong>Gage:</strong> ${gageStr}</div>
                    </div>
                    <p>Klicke auf den Button unten, um dir alle Details anzusehen. Wenn der Act zu deinem Event passt, kannst du dort <strong>kostenlos</strong> zusagen – im Anschluss erhaltet ihr beide eine E-Mail mit euren Kontaktdaten.</p>
                    <p style="text-align: center; margin-top: 25px;">
                        <a href="${responseLink}" style="background: #2563eb; color: #fff; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold; display: inline-block; box-shadow: 0 4px 10px rgba(37,99,235,0.25);">Anfrage ansehen &amp; antworten</a>
                    </p>
                    <hr style="border: 0; border-top: 1px solid #e2e8f0; margin-top: 30px; margin-bottom: 15px;">
                    <p style="font-size: 0.8rem; color: #a0aec0; text-align: center;">GigConnAct<br>Deine Kontakte für Live-Musik und Events</p>
                </div>
            `;

            await sendEmail({ to: orgEmail, subject, html: emailHtml, headers: { 'Reply-To': 'info@gigconnact.de' } });

            // Notify Admin
            const adminHtml = `
                <p>Ein Musiker (ohne Account) hat eine Anfrage an einen Veranstalter gesendet.</p>
                <p><strong>Event:</strong> ${eventName} (${orgEmail})</p>
                <p><strong>Musiker:</strong> ${medRecord.musicianName} (${medRecord.musicianEmail})</p>
                <p><strong>Mediation ID:</strong> ${mediationId}</p>
            `;
            await sendEmail({ to: 'info@gigconnact.de', subject: `[ANFRAGE MUSIKER->VERANSTALTER] ${medRecord.musicianName} -> ${eventName}`, html: adminHtml });

            return { success: true };
        } catch (error) {
            console.error("Error in requestOrganizer:", error);
            throw new functions.https.HttpsError('internal', error.message);
        }
    });

exports.releaseOrganizerInquiryContacts = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .https.onCall(async (data, context) => {
        const { mediationId } = data || {};
        if (!mediationId) {
            throw new functions.https.HttpsError('invalid-argument', 'Fehlende mediationId.');
        }

        try {
            const db = admin.firestore();
            const medRef = db.collection('mediations').doc(mediationId);
            const medDoc = await medRef.get();
            if (!medDoc.exists) {
                throw new functions.https.HttpsError('not-found', 'Anfrage wurde nicht gefunden.');
            }
            const med = medDoc.data();

            await medRef.update({
                status: 'completed',
                completedAt: new Date().toISOString()
            });

            const orgEmail = med.organizerEmail;
            const orgName = med.organizerName || 'Veranstalter';
            const orgPhone = med.organizerPhone || 'Nicht angegeben';
            const musEmail = med.musicianEmail;
            const musName = med.musicianName || 'Musiker';
            const musContact = med.musicianContactName || musName;
            const musPhone = med.musicianPhone || 'Nicht angegeben';
            const eventName = med.eventName || 'Event';

            // 1. Mail an den Veranstalter mit den Kontaktdaten des Musikers
            if (orgEmail) {
                const orgHtml = `
                    <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #fafafa;">
                        <div style="text-align: center; margin-bottom: 20px;">
                            <img src="https://gigconnact.de/discoball.png" alt="GigConnAct Logo" style="width: 70px; height: 70px; object-fit: contain;">
                        </div>
                        <h2 style="color: #2563eb; margin-top: 0; font-size: 1.4rem; text-align: center;">Kontaktdaten freigeschaltet! 🎉</h2>
                        <p>Hallo ${orgName},</p>
                        <p>du hast die Anfrage für dein Event <strong>"${eventName}"</strong> bestätigt. Hier sind die Kontaktdaten des Musikers, damit ihr alle Details direkt klären könnt:</p>
                        <div style="background: #ffffff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 16px; margin: 16px 0; line-height: 1.6;">
                            <div><strong>Act:</strong> ${musName}</div>
                            <div><strong>Ansprechpartner:</strong> ${musContact}</div>
                            <div><strong>E-Mail:</strong> <a href="mailto:${musEmail}" style="color: #2563eb;">${musEmail}</a></div>
                            <div><strong>Telefon:</strong> ${musPhone}</div>
                        </div>
                        <p>Wir wünschen euch ein großartiges Event!</p>
                        <hr style="border: 0; border-top: 1px solid #e2e8f0; margin-top: 30px; margin-bottom: 15px;">
                        <p style="font-size: 0.8rem; color: #a0aec0; text-align: center;">GigConnAct<br>Deine Kontakte für Live-Musik und Events</p>
                    </div>
                `;
                await sendEmail({ to: orgEmail, subject: `Kontaktdaten von ${musName} für dein Event: ${eventName} 🎉`, html: orgHtml });
            }

            // 2. Mail an den Musiker mit den Kontaktdaten des Veranstalters
            if (musEmail) {
                const musHtml = `
                    <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #fafafa;">
                        <div style="text-align: center; margin-bottom: 20px;">
                            <img src="https://gigconnact.de/discoball.png" alt="GigConnAct Logo" style="width: 70px; height: 70px; object-fit: contain;">
                        </div>
                        <h2 style="color: #7c3aed; margin-top: 0; font-size: 1.4rem; text-align: center;">Der Veranstalter hat zugesagt! 🎉</h2>
                        <p>Hallo ${musContact},</p>
                        <p>tolle Neuigkeiten! Der Veranstalter für das Event <strong>"${eventName}"</strong> hat deine Anfrage angenommen. Hier sind die Kontaktdaten für eure direkte Absprache:</p>
                        <div style="background: #ffffff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 16px; margin: 16px 0; line-height: 1.6;">
                            <div><strong>Event:</strong> ${eventName}</div>
                            <div><strong>Veranstalter:</strong> ${orgName}</div>
                            <div><strong>E-Mail:</strong> <a href="mailto:${orgEmail}" style="color: #7c3aed;">${orgEmail}</a></div>
                            <div><strong>Telefon:</strong> ${orgPhone}</div>
                        </div>
                        <p>Wir wünschen dir viel Erfolg und einen fantastischen Gig!</p>
                        <hr style="border: 0; border-top: 1px solid #e2e8f0; margin-top: 30px; margin-bottom: 15px;">
                        <p style="font-size: 0.8rem; color: #a0aec0; text-align: center;">GigConnAct<br>Deine Kontakte für Live-Musik und Events</p>
                    </div>
                `;
                await sendEmail({ to: musEmail, subject: `Zusage & Kontaktdaten für das Event: ${eventName} 🎉`, html: musHtml });
            }

            // 3. Admin-Benachrichtigung
            await sendEmail({
                to: 'info@gigconnact.de',
                subject: `[VERMITTLUNG ERFOLGREICH M->V] ${musName} <-> ${eventName}`,
                html: `<p><strong>Event:</strong> ${eventName}</p><p><strong>Veranstalter:</strong> ${orgName} (${orgEmail})</p><p><strong>Musiker:</strong> ${musName} (${musEmail})</p><p><strong>Mediation ID:</strong> ${mediationId}</p>`
            });

            return { success: true };
        } catch (error) {
            console.error("Error in releaseOrganizerInquiryContacts:", error);
            throw new functions.https.HttpsError('internal', error.message);
        }
    });

exports.declineOrganizerInquiry = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .https.onCall(async (data, context) => {
        const { mediationId } = data || {};
        if (!mediationId) {
            throw new functions.https.HttpsError('invalid-argument', 'Fehlende mediationId.');
        }

        try {
            const db = admin.firestore();
            const medRef = db.collection('mediations').doc(mediationId);
            const medDoc = await medRef.get();
            if (!medDoc.exists) {
                throw new functions.https.HttpsError('not-found', 'Anfrage wurde nicht gefunden.');
            }
            const med = medDoc.data();

            await medRef.update({
                status: 'declined',
                declinedAt: new Date().toISOString()
            });

            if (med.musicianEmail) {
                const html = `
                    <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #fafafa;">
                        <h2 style="color: #7c3aed; margin-top: 0; font-size: 1.35rem;">Update zu deiner Event-Anfrage</h2>
                        <p>Hallo ${med.musicianContactName || med.musicianName || 'Musiker'},</p>
                        <p>der Veranstalter des Events <strong>"${med.eventName}"</strong> hat sich für dieses Event leider anders entschieden.</p>
                        <p>Schau gerne weiter auf dem Gig-Markt vorbei – es kommen täglich neue Events dazu!</p>
                        <p style="text-align: center; margin-top: 20px;">
                            <a href="https://www.gigconnact.de/#/events" style="background: #7c3aed; color: #fff; padding: 10px 20px; text-decoration: none; border-radius: 6px; font-weight: bold; display: inline-block;">Weitere Gigs entdecken</a>
                        </p>
                    </div>
                `;
                await sendEmail({ to: med.musicianEmail, subject: `Update zu deiner Anfrage für: ${med.eventName}`, html });
            }

            return { success: true };
        } catch (error) {
            console.error("Error in declineOrganizerInquiry:", error);
            throw new functions.https.HttpsError('internal', error.message);
        }
    });

// ============================================================================
// NEUES 3-STUFEN-VERMITTLUNGSMODELL:
// 1. Anfrage (requested) -> 2. Match (matched) -> 3. Vermittlung (unlocked, 4,99 € Stripe)
// ============================================================================

const MEDIATION_FEE_CENTS = 699; // 6,99 EUR
const MEDIATION_FEE_DISPLAY = '6,99 €';
const DEFAULT_EVENT_MAX_INQUIRIES = 10;
const DEFAULT_MUSICIAN_MAX_INQUIRIES = 100;
const AUTO_DISPATCH_DURATION_DAYS = 28; // 4 Wochen
const AUTO_DISPATCH_WAVE_INTERVAL_DAYS = 1; // Täglicher Check nach neuen passenden Top-Acts / Events

const MUSICIAN_AUTOPILOT_PLANS = {
    '3m':  { id: '3m',  name: 'Kontaktvermittlungsservice S (3 Monate)',  shortLabel: 'S – 3 Monate',  months: 3,  maxUnlocks: 3,  minGuaranteeUnlocks: 1, priceCents: 1799, priceDisplay: '17,99 €' },
    '6m':  { id: '6m',  name: 'Kontaktvermittlungsservice M (6 Monate)',  shortLabel: 'M – 6 Monate',  months: 6,  maxUnlocks: 6,  minGuaranteeUnlocks: 2, priceCents: 2999, priceDisplay: '29,99 €' },
    '12m': { id: '12m', name: 'Kontaktvermittlungsservice L (12 Monate)', shortLabel: 'L – 12 Monate', months: 12, maxUnlocks: 12, minGuaranteeUnlocks: 3, priceCents: 4999, priceDisplay: '49,99 €' }
};

function hasActiveMusicianAutopilotCredit(mus) {
    if (!mus || mus.autopilotActive !== true || !mus.autopilotValidUntil) return false;
    const validUntil = new Date(mus.autopilotValidUntil);
    if (isNaN(validUntil.getTime()) || validUntil <= new Date()) return false;
    const used = Number(mus.autopilotUnlocksUsed) || 0;
    const maxUnlocks = Number(mus.autopilotMaxUnlocks) || 0;
    return maxUnlocks > 0 && used < maxUnlocks;
}

async function hasActiveOrganizerAutoDispatchCredit(db, eventId, evt) {
    if (!evt || evt.autoDispatchEnabled !== true || evt.autoDispatchStatus === 'completed') return false;
    const targetOffers = Number(evt.autoDispatchTargetOffers || evt.maxInquiries) || DEFAULT_EVENT_MAX_INQUIRIES;
    if (targetOffers <= 0) return false;
    const snap = await db.collection('mediations')
        .where('eventId', '==', eventId)
        .where('status', '==', 'unlocked')
        .get();
    let used = 0;
    snap.forEach(d => {
        const m = d.data() || {};
        if (m.autoDispatched === true || m.autoDispatchedByMusician === true || m.autoAcceptedByOrganizer === true) {
            used++;
        }
    });
    return used < targetOffers;
}

function sanitizeBaseUrl(baseUrl) {
    if (baseUrl && (baseUrl.startsWith('http://localhost') || baseUrl.startsWith('http://127.0.0.1') || baseUrl.startsWith('https://'))) {
        return baseUrl.replace(/\/$/, '');
    }
    return 'https://www.gigconnact.de';
}

const PRIVATE_CONTACT_FIELDS = ['email', 'phone', 'clientEmail', 'clientPhone', 'clientName', 'contactName', 'contactEmail', 'contactPhone'];

async function sanitizeAndMovePrivateContacts(db, collectionName, docId, data) {
    if (!db || !collectionName || !docId || !data || typeof data !== 'object') return false;
    const extracted = {};
    const fieldsToDelete = {};
    let hasPrivateField = false;

    for (const field of PRIVATE_CONTACT_FIELDS) {
        if (data[field] !== undefined && data[field] !== null && String(data[field]).trim() !== '') {
            extracted[field] = data[field];
            fieldsToDelete[field] = admin.firestore.FieldValue.delete();
            hasPrivateField = true;
        } else if (Object.prototype.hasOwnProperty.call(data, field)) {
            fieldsToDelete[field] = admin.firestore.FieldValue.delete();
            hasPrivateField = true;
        }
    }

    if (!hasPrivateField) return false;

    const nowIso = new Date().toISOString();
    if (Object.keys(extracted).length > 0) {
        await db.collection('privateContacts').doc(String(docId)).set({
            ...extracted,
            ownerUid: data.creatorId || null,
            sourceCollection: collectionName,
            sourceId: String(docId),
            updatedAt: nowIso
        }, { merge: true });
    }

    await db.collection(collectionName).doc(String(docId)).update(fieldsToDelete);
    return true;
}

async function resolveOrganizerContactInfo(db, evt, fallbackCreatorId) {
    let email = evt.clientEmail || evt.email || '';
    let name = evt.clientName || evt.contactName || '';
    let phone = evt.clientPhone || evt.phone || '';
    let company = evt.company || '';
    let organizerType = evt.organizerType || '';
    let hidePhone = Boolean(evt.hidePhone === true);
    const creatorId = evt.creatorId || fallbackCreatorId || null;

    // 1. Geschützte privateContacts-Collection für dieses Event prüfen
    if (evt && evt.id) {
        const privDoc = await db.collection('privateContacts').doc(String(evt.id)).get().catch(() => null);
        if (privDoc && privDoc.exists) {
            const p = privDoc.data() || {};
            if (!email || email === 'info@gigconnact.de') email = p.clientEmail || p.email || p.contactEmail || email;
            if (!name || name === 'GigConnAct Team') name = p.clientName || p.contactName || name;
            if (!phone) phone = p.clientPhone || p.phone || p.contactPhone || '';
        }
    }

    if (creatorId) {
        const uDoc = await db.collection('users').doc(creatorId).get().catch(() => null);
        if (uDoc && uDoc.exists) {
            const uData = uDoc.data();
            if (!email || email === 'info@gigconnact.de') email = uData.email || email;
            if (!name || name === 'GigConnAct Team') {
                name = `${uData.firstName || ''} ${uData.lastName || ''}`.trim() || uData.name || name;
            }
            if (!phone) phone = uData.phone || '';
            if (!organizerType) organizerType = uData.organizerType || '';
            if (!company || company === 'Privatperson') {
                if (uData.company && uData.company !== 'Privatperson') {
                    company = uData.company;
                } else if (!company) {
                    company = uData.company || '';
                }
            }
            if (uData.hidePhone === true) hidePhone = true;
        }
    }
    const resolvedOrgType = organizerType || 'Privater Veranstalter';
    const resolvedCompany = company || (resolvedOrgType === 'Privater Veranstalter' ? 'Privatperson' : 'Nicht angegeben');
    return {
        name: name || 'Veranstalter',
        company: resolvedCompany,
        organizerType: resolvedOrgType,
        email: email || '',
        phone: hidePhone ? 'Vom Nutzer ausgeblendet' : (phone || 'Nicht angegeben'),
        hidePhone
    };
}

async function resolveMusicianContactInfo(db, mus, fallbackCreatorId) {
    let email = mus.email || '';
    let name = mus.contactName || mus.name || mus.title || '';
    let phone = mus.phone || '';
    let hidePhone = Boolean(mus.hidePhone === true);
    const creatorId = mus.creatorId || fallbackCreatorId || null;

    // 1. Geschützte privateContacts-Collection für dieses Musiker-Profil prüfen
    if (mus && mus.id) {
        const privDoc = await db.collection('privateContacts').doc(String(mus.id)).get().catch(() => null);
        if (privDoc && privDoc.exists) {
            const p = privDoc.data() || {};
            if (!email) email = p.email || p.contactEmail || '';
            if (!name || name === mus.name || name === mus.title) name = p.contactName || name;
            if (!phone) phone = p.phone || p.contactPhone || '';
        }
    }

    if (creatorId) {
        const uDoc = await db.collection('users').doc(creatorId).get().catch(() => null);
        if (uDoc && uDoc.exists) {
            const uData = uDoc.data();
            if (!email) email = uData.email || '';
            if (!name) name = `${uData.firstName || ''} ${uData.lastName || ''}`.trim() || uData.name || '';
            if (!phone) phone = uData.phone || '';
            if (uData.hidePhone === true) hidePhone = true;
        }
    }
    return {
        actName: mus.name || mus.title || 'Musiker',
        name: name || mus.name || 'Musiker',
        email: email || '',
        phone: hidePhone ? 'Vom Nutzer ausgeblendet' : (phone || 'Nicht angegeben'),
        hidePhone
    };
}

// Idempotent helper: Unlocks contacts + creates chat + sends emails (either paid single unlock or Kontaktvermittlungsservice credit)
async function unlockMediationAfterPayment(mediationId, stripeSession) {
    const db = admin.firestore();
    const medRef = db.collection('mediations').doc(mediationId);
    const medDoc = await medRef.get();

    if (!medDoc.exists) {
        throw new Error(`Vermittlung ${mediationId} nicht gefunden.`);
    }

    const med = medDoc.data();
    if (med.status === 'unlocked' && med.paymentStatus === 'paid' && med.chatId) {
        return { alreadyUnlocked: true, chatId: med.chatId, mediation: med };
    }

    const isAutopilotUnlock = Boolean(
        stripeSession && (stripeSession.unlockedViaAutopilot === true || stripeSession.id === 'autopilot_credit')
    );

    const [evtDoc, musDoc] = await Promise.all([
        db.collection('events').doc(med.eventId).get(),
        db.collection('musicians').doc(med.musicianId).get()
    ]);

    const evt = evtDoc.exists ? evtDoc.data() : {};
    const mus = musDoc.exists ? musDoc.data() : {};

    // Harte serverseitige Kontingent-Sperre (nur für Vermittlungsservice-Anfragen, niemals für direkte Anfragen)
    if (med.status === 'closed_quota_reached') {
        throw new functions.https.HttpsError('failed-precondition', 'Keine Freischaltung mehr möglich – alle gewünschten Kontakte wurden bereits vermittelt.');
    }
    if (med.eventId && med.autoDispatched === true) {
        const evtTargetHard = Number(evt.autoDispatchTargetOffers || evt.maxInquiries) || DEFAULT_EVENT_MAX_INQUIRIES;
        const evtUnlockedHardSnap = await db.collection('mediations')
            .where('eventId', '==', med.eventId)
            .where('status', '==', 'unlocked')
            .get();
        let serviceUnlockedCount = 0;
        evtUnlockedHardSnap.forEach(d => {
            const dm = d.data();
            if (dm && dm.autoDispatched === true) serviceUnlockedCount++;
        });
        if (evt.autoDispatchStatus === 'completed' || serviceUnlockedCount >= evtTargetHard) {
            const nowGuard = new Date().toISOString();
            await medRef.update({
                status: 'closed_quota_reached',
                previousStatus: med.status || 'matched',
                closedReason: 'organizer_quota_reached',
                closedAt: nowGuard,
                updatedAt: nowGuard
            }).catch(() => {});
            throw new functions.https.HttpsError('failed-precondition', 'Keine Freischaltung mehr möglich – für dieses Event wurden bereits alle gewünschten Kontakte vermittelt.');
        }
    }
    if (med.musicianId && med.autoDispatchedByMusician === true) {
        const musMaxHard = Number(mus.autopilotMaxUnlocks) || 3;
        const musUsedHard = Number(mus.autopilotUnlocksUsed) || 0;
        if (mus.autopilotActive === false || mus.autopilotStatus === 'completed' || mus.autopilotStatus === 'expired' || musUsedHard >= musMaxHard) {
            const nowGuard = new Date().toISOString();
            await medRef.update({
                status: 'closed_quota_reached',
                previousStatus: med.status || 'matched',
                closedReason: 'musician_quota_reached',
                closedAt: nowGuard,
                updatedAt: nowGuard
            }).catch(() => {});
            throw new functions.https.HttpsError('failed-precondition', 'Keine Freischaltung mehr möglich – für diesen Musiker wurden bereits alle gewünschten Kontakte vermittelt.');
        }
    }

    const orgContact = await resolveOrganizerContactInfo(db, evt, med.eventCreatorId);
    const musContact = await resolveMusicianContactInfo(db, mus, med.musicianCreatorId);

    const autopilotPlanLabel = mus.autopilotPlanName || 'Kontaktvermittlungsservice';
    const autopilotCreditText = '';

    // Find existing chat or create a new one between musicianId and eventId
    let chatId = med.chatId || null;
    if (!chatId) {
        const existingSnap = await db.collection('chats')
            .where('participants', 'array-contains', med.musicianId)
            .get();
        const found = existingSnap.docs.find(d => {
            const parts = d.data().participants || [];
            return parts.includes(med.eventId);
        });
        if (found) {
            chatId = found.id;
        }
    }

    const now = new Date().toISOString();
    if (!chatId) {
        const deterministicChatId = `chat_${med.musicianId}_${med.eventId}`;
        const existingDetDoc = await db.collection('chats').doc(deterministicChatId).get();
        chatId = deterministicChatId;
        if (!existingDetDoc.exists) {
            const participants = Array.from(new Set([
                med.musicianId,
                med.eventId,
                med.musicianCreatorId,
                med.eventCreatorId
            ].filter(Boolean)));

            await db.collection('chats').doc(chatId).set({
                id: chatId,
                participants: participants,
                eventId: med.eventId,
                musicianId: med.musicianId,
                mediationId: mediationId,
                unlockedByPayment: true,
                updatedAt: now,
                initiatorId: med.musicianId,
                messages: [
                    {
                        senderId: 'system',
                        text: `Vermittlung abgeschlossen! Die Kontaktdaten wurden freigegeben und ihr könnt jetzt direkt hier miteinander chatten.`,
                        timestamp: now
                    }
                ]
            });
        }
    }

    const unlockedContacts = {
        organizer: {
            name: orgContact.name,
            company: orgContact.company,
            organizerType: orgContact.organizerType,
            email: orgContact.email,
            phone: orgContact.phone
        },
        musician: {
            actName: musContact.actName,
            name: musContact.name,
            email: musContact.email,
            phone: musContact.phone
        }
    };

    const updatePayload = {
        status: 'unlocked',
        paymentStatus: 'paid',
        paidAt: now,
        unlockedAt: now,
        chatId: chatId,
        unlockedContacts: unlockedContacts,
        unlockedViaAutopilot: isAutopilotUnlock,
        stripeSessionId: (stripeSession && stripeSession.id) || med.stripeSessionId || null,
        stripePaymentIntentId: (stripeSession && stripeSession.payment_intent) || med.stripePaymentIntentId || null,
        feeAmountCents: isAutopilotUnlock ? 0 : MEDIATION_FEE_CENTS,
        feeCurrency: 'eur'
    };

    await medRef.update(updatePayload);

    // Finanzen: Einzelfreischaltung (6,99 €) automatisch im Kassenbuch erfassen
    if (!isAutopilotUnlock && MEDIATION_FEE_CENTS > 0) {
        try {
            await recordStripeIncomeAndFee(db, {
                paymentIntentId: updatePayload.stripePaymentIntentId,
                sessionId: updatePayload.stripeSessionId,
                amountCents: MEDIATION_FEE_CENTS,
                category: 'einzelfreischaltung',
                description: `Einzelfreischaltung – ${med.eventName || 'Event'} (${musContact.actName || 'Musiker'})`,
                dateIso: now,
                relatedId: mediationId
            });
        } catch (finErr) {
            console.warn('[unlockMediationAfterPayment] Finance tracking failed (non-fatal):', finErr.message);
        }
    }

    // 1. Veranstalter-Vermittlungsservice: Alle Vermittlungsservice-Freischaltungen (beide Richtungen) zählen!
    const isOrganizerServiceMediation = Boolean(med.autoDispatched === true || med.autoDispatchedByMusician === true || med.autoAcceptedByOrganizer === true);
    if (evt && evt.autoDispatchEnabled === true && med.eventId && isOrganizerServiceMediation) {
        try {
            const targetOffers = Number(evt.autoDispatchTargetOffers || evt.maxInquiries) || DEFAULT_EVENT_MAX_INQUIRIES;
            const allEvtMedsSnap = await db.collection('mediations')
                .where('eventId', '==', med.eventId)
                .get();

            const unlockedMeds = [];
            const remainingOpenMeds = [];
            allEvtMedsSnap.forEach(d => {
                const m = { id: d.id, ...d.data() };
                const isEvtService = Boolean(m.autoDispatched === true || m.autoDispatchedByMusician === true || m.autoAcceptedByOrganizer === true);
                if (!isEvtService) return;
                if (m.status === 'unlocked') {
                    unlockedMeds.push(m);
                } else if (m.status === 'requested' || m.status === 'matched') {
                    remainingOpenMeds.push({ ref: d.ref, data: m });
                }
            });

            if (unlockedMeds.length >= targetOffers) {
                await db.collection('events').doc(med.eventId).update({
                    autoDispatchEnabled: false,
                    autoDispatchStatus: 'completed',
                    autoDispatchCompletedAt: now,
                    updatedAt: now
                });

                const eventTitleSafe = med.eventName || evt.name || 'Event';
                const cleanBase = sanitizeBaseUrl(evt.baseUrl || med.baseUrl);
                const eventsMarketUrl = `${cleanBase}/#/events`;
                const unlockedTabUrl = `${cleanBase}/#/vermittlungen?tab=unlocked`;

                // a) Alle übrigen offenen Vermittlungsanfragen & Matches schließen & Musiker informieren
                for (const item of remainingOpenMeds) {
                    const rm = item.data;
                    try {
                        await item.ref.update({
                            status: 'closed_quota_reached',
                            previousStatus: rm.status || 'requested',
                            closedReason: 'organizer_quota_reached',
                            closedAt: now,
                            updatedAt: now
                        });
                        const rmMusDoc = rm.musicianId ? await db.collection('musicians').doc(rm.musicianId).get() : null;
                        const rmMus = rmMusDoc && rmMusDoc.exists ? rmMusDoc.data() : {};
                        const rmMusContact = await resolveMusicianContactInfo(db, rmMus, rm.musicianCreatorId);
                        if (rmMusContact.email) {
                            await sendEmail({
                                to: rmMusContact.email,
                                musicianId: rm.musicianId,
                                eventId: med.eventId,
                                subject: `Vermittlungsservice beendet: ${eventTitleSafe}`,
                                html: `
                                    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; padding: 20px 12px; background-color: #f8fafc; color: #1e293b;">
                                        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width: 560px; margin: 0 auto; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; overflow: hidden;">
                                            <tr><td style="height: 5px; background-color: #7c3aed;"></td></tr>
                                            <tr>
                                                <td style="padding: 28px 28px 22px;">
                                                    <div style="text-align: center; margin-bottom: 16px;">
                                                        <img src="https://gigconnact.de/discoball.png" alt="GigConnAct" style="width: 52px; height: 52px; object-fit: contain;">
                                                    </div>
                                                    <h2 style="margin: 0 0 12px; font-size: 20px; color: #0f172a; text-align: center;">Maximale Kontaktanzahl erreicht</h2>
                                                    <p style="margin: 0 0 12px; font-size: 15px; line-height: 1.6; color: #334155;">Hallo ${rmMusContact.name},</p>
                                                    <p style="margin: 0 0 14px; font-size: 15px; line-height: 1.6; color: #334155;">für das Event <strong>„${eventTitleSafe}“</strong> wurde die maximale Anzahl an gewünschten Top-Act-Kontakten bereits vergeben. Eine Kontaktfreischaltung ist für dieses Event daher leider nicht mehr möglich.</p>
                                                    <p style="margin: 0 0 22px; font-size: 15px; line-height: 1.6; color: #334155;">Auf dem Gig-Markt warten aber bereits weitere passende Events auf dich:</p>
                                                    <div style="text-align: center;">
                                                        <a href="${eventsMarketUrl}" style="background-color: #7c3aed; color: #ffffff; padding: 12px 24px; text-decoration: none; border-radius: 10px; font-weight: 700; font-size: 15px; display: inline-block;">Weitere Events entdecken</a>
                                                    </div>
                                                </td>
                                            </tr>
                                            <tr><td style="padding: 14px 24px 18px; border-top: 1px solid #f1f5f9; text-align: center; font-size: 12px; color: #94a3b8;">GigConnAct<br>Deine Kontakte für Live-Musik und Events</td></tr>
                                        </table>
                                    </div>
                                `
                            });
                        }
                    } catch (rmErr) {
                        console.warn(`Closing remaining musician mediation ${rm.id} failed:`, rmErr.message);
                    }
                }

                // b) Abschluss-Mail mit Kontakt-Zusammenfassung an den Veranstalter
                if (orgContact.email) {
                    const contactsListHtml = unlockedMeds.map((um, idx) => {
                        const mc = (um.unlockedContacts && um.unlockedContacts.musician) || {};
                        const actLabel = mc.actName || um.musicianName || `Top-Act ${idx + 1}`;
                        const nameLine = mc.name ? `<div><strong>Ansprechpartner:</strong> ${mc.name}</div>` : '';
                        const mailLine = mc.email ? `<div><strong>E-Mail:</strong> <a href="mailto:${mc.email}" style="color: #2563eb;">${mc.email}</a></div>` : '';
                        const phoneLine = mc.phone ? `<div><strong>Telefon:</strong> ${mc.phone}</div>` : '';
                        return `
                            <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 12px 14px; margin-bottom: 10px; font-size: 14px; line-height: 1.6;">
                                <div style="font-weight: 800; color: #0f172a; margin-bottom: 4px;">${idx + 1}. ${actLabel}</div>
                                ${nameLine}${mailLine}${phoneLine}
                            </div>
                        `;
                    }).join('');

                    await sendEmail({
                        to: orgContact.email,
                        eventId: med.eventId,
                        subject: `Dein Vermittlungsservice für „${eventTitleSafe}“ ist beendet 🎉`,
                        html: `
                            <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; padding: 20px 12px; background-color: #f8fafc; color: #1e293b;">
                                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width: 580px; margin: 0 auto; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; overflow: hidden;">
                                    <tr><td style="height: 5px; background-color: #2563eb;"></td></tr>
                                    <tr>
                                        <td style="padding: 28px 28px 22px;">
                                            <div style="text-align: center; margin-bottom: 16px;">
                                                <img src="https://gigconnact.de/discoball.png" alt="GigConnAct" style="width: 52px; height: 52px; object-fit: contain;">
                                            </div>
                                            <h2 style="margin: 0 0 12px; font-size: 21px; color: #0f172a; text-align: center;">Vermittlungsservice erfolgreich beendet 🎉</h2>
                                            <p style="margin: 0 0 12px; font-size: 15px; line-height: 1.6; color: #334155;">Hallo ${orgContact.name},</p>
                                            <p style="margin: 0 0 16px; font-size: 15px; line-height: 1.6; color: #334155;">alle <strong>${unlockedMeds.length} von ${targetOffers}</strong> gewünschten Top-Act-Kontakte für dein Event <strong>„${eventTitleSafe}“</strong> wurden vermittelt. Dein Vermittlungsservice wurde daher beendet – es werden keine weiteren Kontakte freigeschaltet.</p>
                                            <p style="margin: 0 0 10px; font-size: 14px; font-weight: 700; color: #0f172a;">Deine erhaltenen Kontakte im Überblick:</p>
                                            ${contactsListHtml}
                                            <div style="text-align: center; margin-top: 20px;">
                                                <a href="${unlockedTabUrl}" style="background-color: #2563eb; color: #ffffff; padding: 12px 24px; text-decoration: none; border-radius: 10px; font-weight: 700; font-size: 15px; display: inline-block;">Alle Kontakte ansehen</a>
                                            </div>
                                        </td>
                                    </tr>
                                    <tr><td style="padding: 14px 24px 18px; border-top: 1px solid #f1f5f9; text-align: center; font-size: 12px; color: #94a3b8;">GigConnAct<br>Deine Kontakte für Live-Musik und Events</td></tr>
                                </table>
                            </div>
                        `
                    });
                }
            }
        } catch (autoStopErr) {
            console.warn('Auto-stop organizer autoDispatch check warning:', autoStopErr.message);
        }
    }

    // 2. Musiker-Vermittlungsservice: Wenn maximale Kontaktanzahl erreicht -> sofort stoppen, offene Anfragen schließen, übrige Veranstalter informieren & Musiker-Zusammenfassung senden
    if (mus && mus.autopilotActive === true && med.musicianId) {
        try {
            const maxMusUnlocks = Number(mus.autopilotMaxUnlocks) || 3;
            const effectiveMusUsed = (Number(mus.autopilotUnlocksUsed) || 0) + (isAutopilotUnlock ? 1 : 0);
            if (effectiveMusUsed >= maxMusUnlocks) {
                await db.collection('musicians').doc(med.musicianId).update({
                    autopilotActive: false,
                    autopilotStatus: 'completed',
                    autopilotEndedReason: 'quota_reached',
                    autopilotEndedAt: now,
                    autopilotEndNoticeSentAt: now,
                    updatedAt: now
                });

                const allMusMedsSnap = await db.collection('mediations')
                    .where('musicianId', '==', med.musicianId)
                    .get();

                const unlockedMusMeds = [];
                const remainingOpenMusMeds = [];
                allMusMedsSnap.forEach(d => {
                    const m = { id: d.id, ...d.data() };
                    const isMusServiceUnlocked = Boolean(
                        m.status === 'unlocked' &&
                        (m.unlockedViaAutopilot === true || m.stripeSessionId === 'autopilot_credit' || (m.autoDispatchedByMusician === true && m.feeAmountCents === 0)) &&
                        (!mus.autopilotStartedAt || !m.unlockedAt || m.unlockedAt >= mus.autopilotStartedAt)
                    );
                    if (isMusServiceUnlocked) {
                        unlockedMusMeds.push(m);
                    } else if (m.autoDispatchedByMusician === true && (m.status === 'requested' || m.status === 'matched')) {
                        remainingOpenMusMeds.push({ ref: d.ref, data: m });
                    }
                });

                const musNameSafe = musContact.actName || mus.name || 'Musiker';
                const cleanBase = sanitizeBaseUrl(mus.baseUrl || med.baseUrl);
                const musiciansMarketUrl = `${cleanBase}/#/musicians`;
                const unlockedTabUrl = `${cleanBase}/#/vermittlungen?tab=unlocked`;

                // a) Alle übrigen offenen Vermittlungsanfragen schließen & Veranstalter informieren
                for (const item of remainingOpenMusMeds) {
                    const rm = item.data;
                    try {
                        await item.ref.update({
                            status: 'closed_quota_reached',
                            previousStatus: rm.status || 'requested',
                            closedReason: 'musician_quota_reached',
                            closedAt: now,
                            updatedAt: now
                        });
                        const rmEvtDoc = rm.eventId ? await db.collection('events').doc(rm.eventId).get() : null;
                        const rmEvt = rmEvtDoc && rmEvtDoc.exists ? rmEvtDoc.data() : {};
                        const rmOrgContact = await resolveOrganizerContactInfo(db, rmEvt, rm.eventCreatorId);
                        if (rmOrgContact.email) {
                            await sendEmail({
                                to: rmOrgContact.email,
                                eventId: rm.eventId,
                                musicianId: med.musicianId,
                                subject: `Vermittlungsservice beendet: ${musNameSafe}`,
                                html: `
                                    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; padding: 20px 12px; background-color: #f8fafc; color: #1e293b;">
                                        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width: 560px; margin: 0 auto; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; overflow: hidden;">
                                            <tr><td style="height: 5px; background-color: #2563eb;"></td></tr>
                                            <tr>
                                                <td style="padding: 28px 28px 22px;">
                                                    <div style="text-align: center; margin-bottom: 16px;">
                                                        <img src="https://gigconnact.de/discoball.png" alt="GigConnAct" style="width: 52px; height: 52px; object-fit: contain;">
                                                    </div>
                                                    <h2 style="margin: 0 0 12px; font-size: 20px; color: #0f172a; text-align: center;">Maximale Kontaktanzahl erreicht</h2>
                                                    <p style="margin: 0 0 12px; font-size: 15px; line-height: 1.6; color: #334155;">Hallo ${rmOrgContact.name},</p>
                                                    <p style="margin: 0 0 14px; font-size: 15px; line-height: 1.6; color: #334155;"><strong>${musNameSafe}</strong> hat die maximale Anzahl an gewünschten Kontaktvermittlungen bereits erreicht. Eine Kontaktfreischaltung über diese Vermittlungsanfrage ist daher leider nicht mehr möglich.</p>
                                                    <p style="margin: 0 0 22px; font-size: 15px; line-height: 1.6; color: #334155;">Auf dem Act-Markt findest du aber jederzeit weitere passende Musiker für dein Event:</p>
                                                    <div style="text-align: center;">
                                                        <a href="${musiciansMarketUrl}" style="background-color: #2563eb; color: #ffffff; padding: 12px 24px; text-decoration: none; border-radius: 10px; font-weight: 700; font-size: 15px; display: inline-block;">Weitere Acts entdecken</a>
                                                    </div>
                                                </td>
                                            </tr>
                                            <tr><td style="padding: 14px 24px 18px; border-top: 1px solid #f1f5f9; text-align: center; font-size: 12px; color: #94a3b8;">GigConnAct<br>Deine Kontakte für Live-Musik und Events</td></tr>
                                        </table>
                                    </div>
                                `
                            });
                        }
                    } catch (rmErr) {
                        console.warn(`Closing remaining organizer mediation ${rm.id} failed:`, rmErr.message);
                    }
                }

                // b) Abschluss-Mail mit Kontakt-Zusammenfassung an den Musiker
                if (musContact.email) {
                    const evtContactsListHtml = unlockedMusMeds.map((um, idx) => {
                        const oc = (um.unlockedContacts && um.unlockedContacts.organizer) || {};
                        const evtLabel = um.eventName || `Event ${idx + 1}`;
                        const nameLine = oc.name ? `<div><strong>Veranstalter:</strong> ${oc.name}${oc.company ? ` (${oc.company})` : ''}</div>` : '';
                        const mailLine = oc.email ? `<div><strong>E-Mail:</strong> <a href="mailto:${oc.email}" style="color: #7c3aed;">${oc.email}</a></div>` : '';
                        const phoneLine = oc.phone ? `<div><strong>Telefon:</strong> ${oc.phone}</div>` : '';
                        return `
                            <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 12px 14px; margin-bottom: 10px; font-size: 14px; line-height: 1.6;">
                                <div style="font-weight: 800; color: #0f172a; margin-bottom: 4px;">${idx + 1}. ${evtLabel}</div>
                                ${nameLine}${mailLine}${phoneLine}
                            </div>
                        `;
                    }).join('');

                    await sendEmail({
                        to: musContact.email,
                        musicianId: med.musicianId,
                        subject: `Dein Vermittlungsservice für „${musNameSafe}“ ist beendet 🎉`,
                        html: `
                            <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; padding: 20px 12px; background-color: #f8fafc; color: #1e293b;">
                                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width: 580px; margin: 0 auto; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; overflow: hidden;">
                                    <tr><td style="height: 5px; background-color: #7c3aed;"></td></tr>
                                    <tr>
                                        <td style="padding: 28px 28px 22px;">
                                            <div style="text-align: center; margin-bottom: 16px;">
                                                <img src="https://gigconnact.de/discoball.png" alt="GigConnAct" style="width: 52px; height: 52px; object-fit: contain;">
                                            </div>
                                            <h2 style="margin: 0 0 12px; font-size: 21px; color: #0f172a; text-align: center;">Vermittlungsservice erfolgreich beendet 🎉</h2>
                                            <p style="margin: 0 0 12px; font-size: 15px; line-height: 1.6; color: #334155;">Hallo ${musContact.name},</p>
                                            <p style="margin: 0 0 16px; font-size: 15px; line-height: 1.6; color: #334155;">alle <strong>${Math.min(effectiveMusUsed, maxMusUnlocks)} von ${maxMusUnlocks}</strong> enthaltenen Kontaktvermittlungen für <strong>„${musNameSafe}“</strong> wurden freigeschaltet. Dein Vermittlungsservice wurde daher beendet.</p>
                                            <p style="margin: 0 0 10px; font-size: 14px; font-weight: 700; color: #0f172a;">Deine erhaltenen Kontakte im Überblick:</p>
                                            ${evtContactsListHtml}
                                            <div style="text-align: center; margin-top: 20px;">
                                                <a href="${unlockedTabUrl}" style="background-color: #7c3aed; color: #ffffff; padding: 12px 24px; text-decoration: none; border-radius: 10px; font-weight: 700; font-size: 15px; display: inline-block;">Alle Kontakte ansehen</a>
                                            </div>
                                        </td>
                                    </tr>
                                    <tr><td style="padding: 14px 24px 18px; border-top: 1px solid #f1f5f9; text-align: center; font-size: 12px; color: #94a3b8;">GigConnAct<br>Deine Kontakte für Live-Musik und Events</td></tr>
                                </table>
                            </div>
                        `
                    });
                }
            }
        } catch (musAutoStopErr) {
            console.warn('Auto-stop musician autopilot check warning:', musAutoStopErr.message);
        }
    }

    const baseUrl = sanitizeBaseUrl(med.baseUrl);
    const chatUrl = `${baseUrl}/#/postbox?chatId=${chatId}`;
    const eventName = med.eventName || evt.name || 'Event';

    // 1. E-Mail an Musiker mit Kontaktdaten des Veranstalters + Chat-Link
    if (musContact.email) {
        const musIntroParagraph = isAutopilotUnlock
            ? `<p>gute Neuigkeiten: Ihr habt ein Match für das Event <strong>"${eventName}"</strong>! Da dein <strong>${autopilotPlanLabel}</strong> aktiv ist, wurden die Kontaktdaten und der Chat ohne weitere Kosten für dich freigeschaltet${autopilotCreditText}:</p>`
            : `<p>vielen Dank für deine Kontaktvermittlungsgebühr (${MEDIATION_FEE_DISPLAY}). Die Kontaktdaten für das Event <strong>"${eventName}"</strong> und der Chat sind ab sofort freigeschaltet:</p>`;
        const musHtml = `
            <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #fafafa;">
                <div style="text-align: center; margin-bottom: 20px;">
                    <img src="https://gigconnact.de/discoball.png" alt="GigConnAct Logo" style="width: 64px; height: 64px; object-fit: contain;">
                </div>
                <h2 style="color: #7c3aed; margin-top: 0; font-size: 1.4rem; text-align: center;">Kontakt freigeschaltet</h2>
                <p>Hallo ${musContact.name},</p>
                ${musIntroParagraph}
                <div style="background: #ffffff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 16px; margin: 16px 0; line-height: 1.7;">
                    <div><strong>Event:</strong> ${eventName}</div>
                    <div><strong>Organisation:</strong> ${orgContact.company}</div>
                    <div><strong>Veranstalter:</strong> ${orgContact.name}</div>
                    <div><strong>E-Mail:</strong> <a href="mailto:${orgContact.email}" style="color: #7c3aed;">${orgContact.email}</a></div>
                    <div><strong>Telefon:</strong> ${orgContact.phone}</div>
                </div>
                <p style="text-align: center; margin-top: 24px;">
                    <a href="${chatUrl}" style="background: #7c3aed; color: #fff; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">Direkt zum Chat</a>
                </p>
                <hr style="border: 0; border-top: 1px solid #e2e8f0; margin-top: 28px; margin-bottom: 14px;">
                <p style="font-size: 0.8rem; color: #a0aec0; text-align: center;">GigConnAct<br>Deine Kontakte für Live-Musik und Events</p>
            </div>
        `;
        await sendEmail({
            to: musContact.email,
            subject: `Kontaktdaten & Chat freigeschaltet: ${eventName} 🎉`,
            html: musHtml,
            eventId: med.eventId,
            musicianId: med.musicianId
        });
    }

    // 2. E-Mail an Veranstalter mit Kontaktdaten des Musikers + Chat-Link
    if (orgContact.email) {
        const orgHtml = `
            <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #fafafa;">
                <div style="text-align: center; margin-bottom: 20px;">
                    <img src="https://gigconnact.de/discoball.png" alt="GigConnAct Logo" style="width: 64px; height: 64px; object-fit: contain;">
                </div>
                <h2 style="color: #2563eb; margin-top: 0; font-size: 1.4rem; text-align: center;">Kontaktdaten &amp; Chat freigeschaltet! 🎉</h2>
                <p>Hallo ${orgContact.name},</p>
                <p>die Vermittlung mit <strong>${musContact.actName}</strong> für dein Event <strong>"${eventName}"</strong> ist abgeschlossen. Hier sind die Kontaktdaten für eure direkte Abstimmung:</p>
                <div style="background: #ffffff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 16px; margin: 16px 0; line-height: 1.7;">
                    <div><strong>Act:</strong> ${musContact.actName}</div>
                    <div><strong>Ansprechpartner:</strong> ${musContact.name}</div>
                    <div><strong>E-Mail:</strong> <a href="mailto:${musContact.email}" style="color: #2563eb;">${musContact.email}</a></div>
                    <div><strong>Telefon:</strong> ${musContact.phone}</div>
                </div>
                <p style="text-align: center; margin-top: 24px;">
                    <a href="${chatUrl}" style="background: #2563eb; color: #fff; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">Direkt zum Chat</a>
                </p>
                <hr style="border: 0; border-top: 1px solid #e2e8f0; margin-top: 28px; margin-bottom: 14px;">
                <p style="font-size: 0.8rem; color: #a0aec0; text-align: center;">GigConnAct<br>Deine Kontakte für Live-Musik und Events</p>
            </div>
        `;
        await sendEmail({
            to: orgContact.email,
            subject: `Kontaktdaten von ${musContact.actName} für dein Event: ${eventName} 🎉`,
            html: orgHtml,
            eventId: med.eventId,
            musicianId: med.musicianId
        });
    }

    // 3. Admin-Benachrichtigung
    await sendEmail({
        to: 'info@gigconnact.de',
        subject: isAutopilotUnlock
            ? `[VERMITTLUNG FREIGESCHALTET – KONTAKTVERMITTLUNGSSERVICE] ${musContact.actName} <-> ${eventName}`
            : `[VERMITTLUNG BEZAHLT ${MEDIATION_FEE_DISPLAY}] ${musContact.actName} <-> ${eventName}`,
        html: `
            ${isAutopilotUnlock
                ? `<p>Eine Vermittlung wurde über den gebuchten <strong>${autopilotPlanLabel}</strong>${autopilotCreditText} ohne Einzelgebühr freigeschaltet.</p>`
                : `<p>Eine ${MEDIATION_FEE_DISPLAY} Vermittlung wurde erfolgreich über Stripe bezahlt und freigeschaltet.</p>`}
            <p><strong>Mediation ID:</strong> ${mediationId}</p>
            <p><strong>Event:</strong> ${eventName} (${orgContact.name} / ${orgContact.email})</p>
            <p><strong>Musiker:</strong> ${musContact.actName} (${musContact.email})</p>
            <p><strong>Chat ID:</strong> ${chatId}</p>
        `
    });

    return { alreadyUnlocked: false, chatId, unlockedContacts };
}

// 1. ANFRAGE SENDEN (Musiker <-> Veranstalter, ohne Kontaktdaten)
exports.createPlatformInquiry = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .https.onCall(async (data, context) => {
        if (!context.auth) {
            throw new functions.https.HttpsError('unauthenticated', 'Bitte melde dich an, um eine Anfrage zu senden.');
        }

        const { eventId, musicianId, baseUrl } = data || {};
        if (!eventId || !musicianId) {
            throw new functions.https.HttpsError('invalid-argument', 'Fehlende eventId oder musicianId.');
        }

        const uid = context.auth.uid;
        const userEmail = (context.auth.token && context.auth.token.email) || '';
        const isAdmin = isAdminEmail(userEmail);
        const cleanBaseUrl = sanitizeBaseUrl(baseUrl);

        try {
            const db = admin.firestore();
            const [evtDoc, musDoc] = await Promise.all([
                db.collection('events').doc(eventId).get(),
                db.collection('musicians').doc(musicianId).get()
            ]);

            if (!evtDoc.exists) {
                throw new functions.https.HttpsError('not-found', 'Event wurde nicht gefunden.');
            }
            if (!musDoc.exists) {
                throw new functions.https.HttpsError('not-found', 'Musiker-Profil wurde nicht gefunden.');
            }

            const evt = evtDoc.data();
            const mus = musDoc.data();

            const isEventOwner = evt.creatorId === uid || (userEmail && (evt.email === userEmail || evt.clientEmail === userEmail));
            const isMusicianOwner = mus.creatorId === uid || (userEmail && mus.email === userEmail);

            if (!isEventOwner && !isMusicianOwner && !isAdmin) {
                throw new functions.https.HttpsError('permission-denied', 'Du kannst nur für dein eigenes Profil oder Event Anfragen senden.');
            }

            const initiatedBy = isMusicianOwner ? 'musician' : 'organizer';

            // Pflichtprüfung: Absender muss eine aktive Ausschreibung haben (nicht gelöscht, nicht pausiert/offline, kein Demo-Profil)
            const isListingActive = (docData) => Boolean(
                docData &&
                docData.isDemo !== true &&
                docData.isDeleted !== true &&
                docData.deleted !== true &&
                docData.status !== 'deleted' &&
                docData.status !== 'inactive' &&
                docData.status !== 'paused' &&
                docData.isActive !== false &&
                docData.isOnline !== false
            );

            if (initiatedBy === 'musician' && !isListingActive(mus)) {
                throw new functions.https.HttpsError(
                    'failed-precondition',
                    'Um eine Anfrage senden zu können, benötigst du ein aktives Musiker-Profil.'
                );
            }
            if (initiatedBy === 'organizer' && !isListingActive(evt)) {
                throw new functions.https.HttpsError(
                    'failed-precondition',
                    'Um eine Anfrage senden zu können, benötigst du eine aktive Event-Ausschreibung.'
                );
            }
            const mediationId = `med_pair_${musicianId}_${eventId}`;
            const medRef = db.collection('mediations').doc(mediationId);
            const existingDoc = await medRef.get();

            if (existingDoc.exists) {
                const existing = existingDoc.data();
                if (['requested', 'matched', 'unlocked'].includes(existing.status)) {
                    return { success: true, mediationId, status: existing.status, alreadyExists: true };
                }
            }

            // Anfragen-Limit der Empfängerseite prüfen (Events: Standard 10, Musiker: Standard 100)
            if (initiatedBy === 'musician') {
                const evtLimit = Number(evt.maxInquiries) || DEFAULT_EVENT_MAX_INQUIRIES;
                const evtCount = Number(evt.inquiryCount) || 0;
                if (evtCount >= evtLimit) {
                    throw new functions.https.HttpsError(
                        'failed-precondition',
                        `Dieses Event hat sein maximales Anfragen-Limit (${evtLimit}) bereits erreicht.`
                    );
                }
            } else {
                const musLimit = Number(mus.maxInquiries) || DEFAULT_MUSICIAN_MAX_INQUIRIES;
                const musCount = Number(mus.inquiryCount) || 0;
                if (musCount >= musLimit) {
                    throw new functions.https.HttpsError(
                        'failed-precondition',
                        `Dieses Musiker-Profil hat sein maximales Anfragen-Limit (${musLimit}) bereits erreicht.`
                    );
                }
            }

            const now = new Date().toISOString();
            const eventName = evt.name || evt.title || 'Event';
            const eventDate = evt.date || (Array.isArray(evt.dates) && evt.dates[0]) || '';
            const eventLocation = evt.location || (Array.isArray(evt.locations) && evt.locations[0]) || '';
            const musicianName = mus.name || mus.title || 'Musiker';
            const matchScore = calculateMatch(mus, evt, initiatedBy);

            // Auto-Annahme prüfen: Wenn die Empfängerseite einen aktiven Vermittlungsservice hat UND Score > 70 %
            const isTopFit = matchScore > 70;
            const receiverOrgAutoAccept = Boolean(
                initiatedBy === 'musician' &&
                isTopFit &&
                await hasActiveOrganizerAutoDispatchCredit(db, eventId, evt)
            );
            const receiverMusAutoAccept = Boolean(
                initiatedBy === 'organizer' &&
                isTopFit &&
                hasActiveMusicianAutopilotCredit(mus)
            );
            const isAutoAccepted = receiverOrgAutoAccept || receiverMusAutoAccept;
            const instantAutopilotUnlock = Boolean(
                isAutoAccepted && hasActiveMusicianAutopilotCredit(mus)
            );

            // WICHTIG: Vor Bezahlung KEINE Kontaktdaten (keine E-Mail, kein Telefon, kein Veranstalter-Klarname) speichern!
            const record = {
                id: mediationId,
                platformFlow: true,
                eventId: eventId,
                musicianId: musicianId,
                eventCreatorId: evt.creatorId || null,
                musicianCreatorId: mus.creatorId || null,
                initiatedBy: initiatedBy,
                matchScore: matchScore,
                ...(receiverOrgAutoAccept ? { autoDispatched: true, autoAcceptedByOrganizer: true } : {}),
                ...(receiverMusAutoAccept ? { autoDispatchedByMusician: true, autoAcceptedByMusician: true } : {}),
                eventName: eventName,
                eventDate: eventDate,
                eventLocation: eventLocation,
                eventBudget: evt.budget || evt.maxBudget || null,
                musicianName: musicianName,
                status: isAutoAccepted ? 'matched' : 'requested',
                ...(isAutoAccepted ? { matchedAt: now } : {}),
                paymentStatus: 'unpaid',
                chatId: null,
                unlockedContacts: null,
                baseUrl: cleanBaseUrl,
                createdAt: now,
                updatedAt: now
            };

            await medRef.set(record, { merge: true });

            // Anfragen-Zähler der Empfängerseite atomar hochzählen (bleibt auch bei Ablehnung bestehen)
            if (initiatedBy === 'musician') {
                await db.collection('events').doc(eventId).set({
                    inquiryCount: admin.firestore.FieldValue.increment(1),
                    maxInquiries: Number(evt.maxInquiries) || DEFAULT_EVENT_MAX_INQUIRIES
                }, { merge: true });
            } else {
                await db.collection('musicians').doc(musicianId).set({
                    inquiryCount: admin.firestore.FieldValue.increment(1),
                    maxInquiries: Number(mus.maxInquiries) || DEFAULT_MUSICIAN_MAX_INQUIRIES
                }, { merge: true });
            }

            // Fall 1: Auto-Annahme + sofortige kostenlose Freischaltung über Musiker-Vermittlungsservice
            if (instantAutopilotUnlock) {
                const unlockRes = await unlockMediationAfterPayment(mediationId, {
                    id: 'autopilot_credit',
                    payment_intent: mus.autopilotPaymentIntentId || null,
                    unlockedViaAutopilot: true
                });
                await db.collection('musicians').doc(musicianId).set({
                    autopilotUnlocksUsed: admin.firestore.FieldValue.increment(1),
                    updatedAt: now
                }, { merge: true });

                return {
                    success: true,
                    mediationId,
                    status: 'unlocked',
                    unlockedViaAutopilot: true,
                    autoAccepted: true,
                    chatId: unlockRes.chatId || null
                };
            }

            // Fall 2: Auto-Annahme durch Veranstalter-Vermittlungsservice, Musiker hat kein Paket -> sofortiges Match (6,99 € Freischaltung)
            if (receiverOrgAutoAccept) {
                const matchesLink = `${cleanBaseUrl}/#/vermittlungen?tab=matches`;
                const [orgContactAuto, musContactAuto] = await Promise.all([
                    resolveOrganizerContactInfo(db, evt, evt.creatorId),
                    resolveMusicianContactInfo(db, mus, mus.creatorId)
                ]);
                if (musContactAuto.email) {
                    await sendEmail({
                        to: musContactAuto.email,
                        subject: `Sofort-Match! Jetzt Kontaktdaten für „${eventName}“ freischalten 🎉`,
                        eventId,
                        musicianId,
                        html: `
                            <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #fafafa;">
                                <h2 style="color: #7c3aed; margin-top: 0;">Ihr habt ein Sofort-Match! 🎉</h2>
                                <p>Hallo ${musContactAuto.name},</p>
                                <p>deine Anfrage für das Event <strong>„${eventName}“</strong> (${matchScore}% Score) wurde über den Veranstalter-Vermittlungsservice angenommen!</p>
                                <p>Sobald du die Kontaktdaten für einmalig <strong>${MEDIATION_FEE_DISPLAY}</strong> freischaltest, werden die Kontaktdaten beider Parteien sowie der Chat sofort freigegeben.</p>
                                <p style="text-align: center; margin-top: 24px;">
                                    <a href="${matchesLink}" style="background: #fef9c3; color: #854d0e; border: 1.5px solid #eab308; padding: 12px 24px; text-decoration: none; border-radius: 10px; font-weight: bold; display: inline-block;">Kontaktdaten freischalten</a>
                                </p>
                            </div>
                        `
                    }).catch(() => {});
                }
                if (orgContactAuto.email) {
                    await sendEmail({
                        to: orgContactAuto.email,
                        subject: `Sofort-Match mit ${musContactAuto.actName} für dein Event: ${eventName} 🎉`,
                        eventId,
                        musicianId,
                        html: `
                            <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #fafafa;">
                                <p style="margin-top: 0;">Hallo ${orgContactAuto.name},</p>
                                <p><strong>${musContactAuto.actName}</strong> (${matchScore}% Score) hat dein Event <strong>„${eventName}“</strong> angefragt – dein Vermittlungsservice hat ein Match bestätigt.</p>
                                <p>Sobald der Musiker eure Kontaktdaten freischaltet, erhältst du Zugriff und der Musiker kann sich direkt bei dir melden.</p>
                                <p style="text-align: center; margin-top: 24px;">
                                    <a href="${matchesLink}" style="background: #2563eb; color: #fff; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">Match ansehen</a>
                                </p>
                            </div>
                        `
                    }).catch(() => {});
                }
                return {
                    success: true,
                    mediationId,
                    status: 'matched',
                    autoAccepted: true
                };
            }

            // E-Mail-Benachrichtigung an die Empfängerseite + Bestätigungsmail an den Absender (ohne Kontaktdaten)
            const inboxLink = `${cleanBaseUrl}/#/vermittlungen?tab=requests`;
            const sentLink = `${cleanBaseUrl}/#/vermittlungen?tab=requests&dir=sent`;
            const [orgContact, musContact] = await Promise.all([
                resolveOrganizerContactInfo(db, evt, evt.creatorId),
                resolveMusicianContactInfo(db, mus, mus.creatorId)
            ]);

            if (initiatedBy === 'musician') {
                if (orgContact.email) {
                    await sendEmail({
                        to: orgContact.email,
                        subject: `Neue direkte Anfrage von ${musicianName} für dein Event: ${eventName} 🎵`,
                        eventId,
                        musicianId,
                        html: `
                            <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #fafafa;">
                                <h2 style="color: #2563eb; margin-top: 0;">Neue direkte Musiker-Anfrage erhalten 🎵</h2>
                                <p>Hallo ${orgContact.name},</p>
                                <p><strong>${musicianName}</strong> hat eine direkte Anfrage für dein Event <strong>"${eventName}"</strong> gesendet.</p>
                                <p>Logge dich auf GigConnAct ein, um dir alle Details anzusehen und die direkte Anfrage anzunehmen (Match) oder abzulehnen.</p>
                                <p style="text-align: center; margin-top: 24px;">
                                    <a href="${inboxLink}" style="background: #2563eb; color: #fff; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">Direkte Anfrage ansehen</a>
                                </p>
                            </div>
                        `
                    });
                }
                if (musContact.email) {
                    await sendEmail({
                        to: musContact.email,
                        subject: `Deine direkte Anfrage für "${eventName}" wurde gesendet 🎵`,
                        eventId,
                        musicianId,
                        html: `
                            <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #fafafa;">
                                <p style="margin-top: 0;">Hallo ${musContact.name},</p>
                                <p>deine direkte Anfrage für das Event <strong>"${eventName}"</strong>${eventLocation ? ` in <strong>${eventLocation}</strong>` : ''} wurde erfolgreich an den Veranstalter übermittelt.</p>
                                <p>Sobald der Veranstalter deine direkte Anfrage annimmt, entsteht ein Match und du wirst sofort per E-Mail informiert.</p>
                                <p style="text-align: center; margin-top: 24px;">
                                    <a href="${sentLink}" style="background: #7c3aed; color: #fff; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">Gesendete Anfragen ansehen</a>
                                </p>
                            </div>
                        `
                    });
                }
            } else {
                if (musContact.email) {
                    await sendEmail({
                        to: musContact.email,
                        subject: `Neue direkte Event-Anfrage erhalten: ${eventName} 🎸`,
                        eventId,
                        musicianId,
                        html: `
                            <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #fafafa;">
                                <h2 style="color: #7c3aed; margin-top: 0;">Neue direkte Event-Anfrage erhalten 🎸</h2>
                                <p>Hallo ${musContact.name},</p>
                                <p>ein Veranstalter hat eine direkte Anfrage für das Event <strong>"${eventName}"</strong>${eventLocation ? ` in <strong>${eventLocation}</strong>` : ''} an dich gesendet.</p>
                                <p>Schau dir jetzt alle Event-Kriterien auf GigConnAct an und akzeptiere die direkte Anfrage, um ein Match zu erstellen.</p>
                                <p style="text-align: center; margin-top: 24px;">
                                    <a href="${inboxLink}" style="background: #7c3aed; color: #fff; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">Direkte Anfrage ansehen</a>
                                </p>
                            </div>
                        `
                    });
                }
                if (orgContact.email) {
                    await sendEmail({
                        to: orgContact.email,
                        subject: `Deine direkte Anfrage an ${musicianName} wurde gesendet 🎸`,
                        eventId,
                        musicianId,
                        html: `
                            <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #fafafa;">
                                <p style="margin-top: 0;">Hallo ${orgContact.name},</p>
                                <p>deine direkte Anfrage an <strong>${musicianName}</strong> für dein Event <strong>"${eventName}"</strong> wurde erfolgreich übermittelt.</p>
                                <p>Sobald der Musiker deine direkte Anfrage annimmt, entsteht ein Match und du wirst sofort per E-Mail informiert.</p>
                                <p style="text-align: center; margin-top: 24px;">
                                    <a href="${sentLink}" style="background: #2563eb; color: #fff; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">Gesendete Anfragen ansehen</a>
                                </p>
                            </div>
                        `
                    });
                }
            }

            // Admin-Info an info@gigconnact.de bei jeder neuen direkten Anfrage
            const directionLabel = initiatedBy === 'musician' ? 'Musiker → Veranstalter' : 'Veranstalter → Musiker';
            await sendEmail({
                to: 'info@gigconnact.de',
                skipMirror: true,
                subject: `[NEUE ANFRAGE – ${directionLabel}] ${musContact.actName} ↔ ${eventName}`,
                html: `
                    <div style="font-family: Arial, sans-serif; padding: 20px; color: #1e293b; max-width: 620px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #ffffff;">
                        <h2 style="color: #7c3aed; margin-top: 0;">Neue direkte Anfrage gesendet 📩</h2>
                        <table style="width: 100%; border-collapse: collapse; font-size: 0.92rem;">
                            <tr><td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0; color: #64748b; width: 160px;"><strong>Richtung:</strong></td><td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0;"><strong>${directionLabel}</strong></td></tr>
                            <tr><td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0; color: #64748b;"><strong>Musiker:</strong></td><td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0;">${musContact.actName} (${musContact.email || '—'})</td></tr>
                            <tr><td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0; color: #64748b;"><strong>Veranstalter / Event:</strong></td><td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0;">${orgContact.name} – „${eventName}“${eventLocation ? ` (${eventLocation})` : ''} (${orgContact.email || '—'})</td></tr>
                            <tr><td style="padding: 8px 0; color: #64748b;"><strong>Mediation ID:</strong></td><td style="padding: 8px 0;">${mediationId}</td></tr>
                        </table>
                    </div>
                `
            });

            return { success: true, mediationId, status: 'requested', alreadyExists: false };
        } catch (error) {
            if (error instanceof functions.https.HttpsError) throw error;
            console.error("Error in createPlatformInquiry:", error);
            throw new functions.https.HttpsError('internal', error.message || 'Fehler beim Senden der Anfrage.');
        }
    });

// 2. ANFRAGE ANNEHMEN (-> MATCH) ODER ABLEHNEN
exports.respondToPlatformInquiry = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .https.onCall(async (data, context) => {
        if (!context.auth) {
            throw new functions.https.HttpsError('unauthenticated', 'Bitte melde dich an.');
        }

        const { mediationId, action, baseUrl } = data || {};
        if (!mediationId || !['accept', 'decline'].includes(action)) {
            throw new functions.https.HttpsError('invalid-argument', 'Ungültige Parameter.');
        }

        const uid = context.auth.uid;
        const userEmail = (context.auth.token && context.auth.token.email) || '';
        const isAdmin = isAdminEmail(userEmail);
        const cleanBaseUrl = sanitizeBaseUrl(baseUrl);

        try {
            const db = admin.firestore();
            const medRef = db.collection('mediations').doc(mediationId);
            const medDoc = await medRef.get();
            if (!medDoc.exists) {
                throw new functions.https.HttpsError('not-found', 'Anfrage wurde nicht gefunden.');
            }
            const med = medDoc.data();

            const isMatchedUnlockDecline = med.status === 'matched' && action === 'decline';
            if (med.status !== 'requested' && !isMatchedUnlockDecline) {
                throw new functions.https.HttpsError('failed-precondition', 'Diese Anfrage wurde bereits bearbeitet.');
            }

            const [evtDoc, musDoc] = await Promise.all([
                db.collection('events').doc(med.eventId).get(),
                db.collection('musicians').doc(med.musicianId).get()
            ]);
            const evt = evtDoc.exists ? evtDoc.data() : {};
            const mus = musDoc.exists ? musDoc.data() : {};

            const isEventOwner = med.eventCreatorId === uid || evt.creatorId === uid || (userEmail && (evt.email === userEmail || evt.clientEmail === userEmail));
            const isMusicianOwner = med.musicianCreatorId === uid || mus.creatorId === uid || (userEmail && mus.email === userEmail);

            // Nur die Empfängerseite darf akzeptieren/ablehnen (bei Match-Freischaltung der beteiligte Musiker)
            const canRespond = isAdmin || (isMatchedUnlockDecline ? isMusicianOwner : (med.initiatedBy === 'musician' ? isEventOwner : isMusicianOwner));
            if (!canRespond) {
                throw new functions.https.HttpsError('permission-denied', 'Du bist nicht berechtigt, auf diese Anfrage zu antworten.');
            }

            const now = new Date().toISOString();
            const orgContact = await resolveOrganizerContactInfo(db, evt, med.eventCreatorId);
            const musContact = await resolveMusicianContactInfo(db, mus, med.musicianCreatorId);

            if (action === 'accept') {
                // First-come, first-served: Nur für Vermittlungsservice-Anfragen prüfen (direkte Anfragen sind unabhängig)
                if (med.eventId && med.autoDispatched === true) {
                    const evtTarget = Number(evt.autoDispatchTargetOffers || evt.maxInquiries) || DEFAULT_EVENT_MAX_INQUIRIES;
                    const evtUnlockedSnap = await db.collection('mediations')
                        .where('eventId', '==', med.eventId)
                        .where('status', '==', 'unlocked')
                        .get();
                    let serviceUnlocked = 0;
                    evtUnlockedSnap.forEach(d => {
                        const dm = d.data();
                        if (dm && dm.autoDispatched === true) serviceUnlocked++;
                    });
                    if (evt.autoDispatchStatus === 'completed' || serviceUnlocked >= evtTarget) {
                        await medRef.update({ status: 'closed_quota_reached', previousStatus: med.status || 'requested', closedAt: now, updatedAt: now }).catch(() => {});
                        throw new functions.https.HttpsError('failed-precondition', 'Keine Freischaltung mehr möglich – für dieses Event wurden bereits alle gewünschten Kontakte vermittelt.');
                    }
                }
                if (med.musicianId && med.autoDispatchedByMusician === true) {
                    const musMax = Number(mus.autopilotMaxUnlocks) || 3;
                    const musUsed = Number(mus.autopilotUnlocksUsed) || 0;
                    if (mus.autopilotActive === false || mus.autopilotStatus === 'completed' || mus.autopilotStatus === 'expired' || musUsed >= musMax) {
                        await medRef.update({ status: 'closed_quota_reached', previousStatus: med.status || 'requested', closedAt: now, updatedAt: now }).catch(() => {});
                        throw new functions.https.HttpsError('failed-precondition', 'Keine Freischaltung mehr möglich – für diesen Musiker wurden bereits alle gewünschten Kontakte vermittelt.');
                    }
                }

                await medRef.update({
                    status: 'matched',
                    matchedAt: now,
                    updatedAt: now
                });

                const isAutoService = Boolean(med.autoDispatched || med.autoDispatchedByMusician);
                const sourceLabel = isAutoService ? 'Kontaktvermittlungsservice' : 'Direkte Anfrage';
                const senderLabel = med.initiatedBy === 'musician'
                    ? `Musiker: ${musContact.actName} (${musContact.email || '—'})`
                    : `Veranstalter: ${orgContact.name} – Event „${med.eventName || evt.name || '—'}“ (${orgContact.email || '—'})`;
                const accepterLabel = med.initiatedBy === 'musician'
                    ? `Veranstalter: ${orgContact.name} – Event „${med.eventName || evt.name || '—'}“ (${orgContact.email || '—'})`
                    : `Musiker: ${musContact.actName} (${musContact.email || '—'})`;
                const instantAutopilot = Boolean(isAutoService && hasActiveMusicianAutopilotCredit(mus));

                // Automatische Admin-Info an info@gigconnact.de bei jedem neuen Match
                await sendEmail({
                    to: 'info@gigconnact.de',
                    subject: `[NEUES MATCH – ${sourceLabel.toUpperCase()}] ${musContact.actName} ↔ ${med.eventName || evt.name || 'Event'}`,
                    skipMirror: true,
                    html: `
                        <div style="font-family: Arial, sans-serif; padding: 20px; color: #1e293b; max-width: 620px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #ffffff;">
                            <h2 style="color: #7c3aed; margin-top: 0;">Neues Match auf GigConnAct 🎉</h2>
                            <table style="width: 100%; border-collapse: collapse; font-size: 0.92rem;">
                                <tr>
                                    <td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0; color: #64748b; width: 170px;"><strong>Herkunft:</strong></td>
                                    <td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0;"><strong>${sourceLabel}</strong></td>
                                </tr>
                                <tr>
                                    <td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0; color: #64748b;"><strong>Anfrage gesendet von:</strong></td>
                                    <td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0;">${senderLabel}</td>
                                </tr>
                                <tr>
                                    <td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0; color: #64748b;"><strong>Angenommen von:</strong></td>
                                    <td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0;">${accepterLabel}</td>
                                </tr>
                                <tr>
                                    <td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0; color: #64748b;"><strong>Event:</strong></td>
                                    <td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0;">${med.eventName || evt.name || '—'}${med.eventDate ? ` (${med.eventDate})` : ''}</td>
                                </tr>
                                <tr>
                                    <td style="padding: 8px 0; color: #64748b;"><strong>Status:</strong></td>
                                    <td style="padding: 8px 0;">${instantAutopilot ? 'Sofort über Kontaktvermittlungsservice für Musiker-Paket freigeschaltet' : `Wartet auf Freischaltung durch Musiker (${MEDIATION_FEE_DISPLAY})`}</td>
                                </tr>
                            </table>
                        </div>
                    `
                });

                // Falls der Musiker ein aktives Kontaktvermittlungsservice-Paket mit freiem Kontingent hat -> sofort gratis freischalten!
                if (instantAutopilot) {
                    const unlockRes = await unlockMediationAfterPayment(mediationId, {
                        id: 'autopilot_credit',
                        payment_intent: mus.autopilotPaymentIntentId || null,
                        unlockedViaAutopilot: true
                    });
                    await db.collection('musicians').doc(med.musicianId).set({
                        autopilotUnlocksUsed: admin.firestore.FieldValue.increment(1),
                        updatedAt: now
                    }, { merge: true });

                    return {
                        success: true,
                        status: 'unlocked',
                        unlockedViaAutopilot: true,
                        chatId: unlockRes.chatId || null
                    };
                }

                const matchesLink = `${cleanBaseUrl}/#/vermittlungen?tab=matches`;

                // Mail an Musiker: Match entstanden -> Ball liegt jetzt beim Musiker
                if (musContact.email) {
                    await sendEmail({
                        to: musContact.email,
                        subject: `Match! Jetzt Kontaktdaten für "${med.eventName}" freischalten 🎉`,
                        eventId: med.eventId,
                        musicianId: med.musicianId,
                        html: `
                            <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #fafafa;">
                                <h2 style="color: #7c3aed; margin-top: 0;">Ihr habt ein Match! 🎉</h2>
                                <p>Hallo ${musContact.name},</p>
                                <p>beide Seiten haben Interesse für das Event <strong>"${med.eventName}"</strong> bestätigt. <strong>Der Ball liegt jetzt bei dir!</strong></p>
                                <p>Sobald du die Kontaktdaten für einmalig <strong>${MEDIATION_FEE_DISPLAY}</strong> freischaltest, werden die Kontaktdaten beider Parteien sowie der Chat sofort freigegeben und du kannst direkt Kontakt aufnehmen.</p>
                                <p style="text-align: center; margin-top: 24px;">
                                    <a href="${matchesLink}" style="background: #fef9c3; color: #854d0e; border: 1.5px solid #eab308; padding: 12px 24px; text-decoration: none; border-radius: 10px; font-weight: bold; display: inline-block;">Kontaktdaten freischalten</a>
                                </p>
                            </div>
                        `
                    });
                }

                // Mail an Veranstalter: Match entstanden -> Ball liegt jetzt beim Musiker
                if (orgContact.email) {
                    await sendEmail({
                        to: orgContact.email,
                        subject: `Match mit ${musContact.actName} für dein Event: ${med.eventName} 🎉`,
                        eventId: med.eventId,
                        musicianId: med.musicianId,
                        html: `
                            <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #fafafa;">
                                <p style="margin-top: 0;">Hallo ${orgContact.name},</p>
                                <p>du und <strong>${musContact.actName}</strong> habt ein Match für dein Event <strong>"${med.eventName}"</strong>.</p>
                                <p><strong>Der Ball liegt jetzt beim Musiker:</strong> Wir haben ${musContact.actName} bereits informiert. Sobald der Musiker Eure Kontaktdaten freischaltet, erhältst du Zugriff und der Musiker kann sich direkt bei dir melden.</p>
                                <p style="text-align: center; margin-top: 24px;">
                                    <a href="${matchesLink}" style="background: #2563eb; color: #fff; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">Match ansehen</a>
                                </p>
                            </div>
                        `
                    });
                }

                return { success: true, status: 'matched' };
            } else {
                if (isMatchedUnlockDecline) {
                    await medRef.update({
                        status: 'declined',
                        declinedStage: 'matched_unlock',
                        declinedBy: uid,
                        declinedAt: now,
                        updatedAt: now
                    });

                    const evtTitleSafe = med.eventName || evt.name || 'Event';
                    const declineSourceLabel = (med.autoDispatched || med.autoDispatchedByMusician) ? 'Vermittlungsservice' : 'Direkte Anfrage';
                    const gigMarketUrl = `${cleanBaseUrl}/#/events`;
                    const actMarketUrl = `${cleanBaseUrl}/#/musicians`;
                    const vermUrl = `${cleanBaseUrl}/#/vermittlungen`;

                    // 1. Bestätigungsmail an den Absager (Musiker)
                    if (musContact.email) {
                        await sendEmail({
                            to: musContact.email,
                            subject: `Bestätigung: Freischaltung für „${evtTitleSafe}“ abgelehnt`,
                            eventId: med.eventId,
                            musicianId: med.musicianId,
                            html: `
                                <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; padding: 20px 12px; background-color: #f8fafc; color: #1e293b;">
                                    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width: 560px; margin: 0 auto; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; overflow: hidden;">
                                        <tr><td style="height: 5px; background-color: #7c3aed;"></td></tr>
                                        <tr>
                                            <td style="padding: 28px 28px 24px;">
                                                <div style="text-align: center; margin-bottom: 16px;">
                                                    <img src="https://gigconnact.de/discoball.png" alt="GigConnAct" style="width: 52px; height: 52px; object-fit: contain;">
                                                </div>
                                                <h2 style="margin: 0 0 12px; font-size: 20px; color: #0f172a; text-align: center;">Freischaltung abgelehnt</h2>
                                                <p style="margin: 0 0 12px; font-size: 15px; line-height: 1.6; color: #334155;">Hallo ${musContact.name},</p>
                                                <p style="margin: 0 0 14px; font-size: 15px; line-height: 1.6; color: #334155;">hiermit bestätigen wir, dass du die Kontaktfreischaltung für das Event <strong>„${evtTitleSafe}“</strong> abgelehnt hast. Es fallen keine Kosten für dich an und der Veranstalter wurde entsprechend informiert.</p>
                                                <div style="text-align: center; margin-top: 20px;">
                                                    <a href="${gigMarketUrl}" style="background-color: #7c3aed; color: #ffffff; padding: 12px 24px; text-decoration: none; border-radius: 10px; font-weight: 700; font-size: 15px; display: inline-block;">Weitere Events entdecken</a>
                                                </div>
                                            </td>
                                        </tr>
                                        <tr><td style="padding: 14px 24px 18px; border-top: 1px solid #f1f5f9; text-align: center; font-size: 12px; color: #94a3b8;">GigConnAct<br>Deine Kontakte für Live-Musik und Events</td></tr>
                                    </table>
                                </div>
                            `
                        });
                    }

                    // 2. Info-Mail an die andere Partei (Veranstalter)
                    if (orgContact.email) {
                        await sendEmail({
                            to: orgContact.email,
                            subject: `Update zu deinem Match für „${evtTitleSafe}“`,
                            eventId: med.eventId,
                            musicianId: med.musicianId,
                            html: `
                                <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; padding: 20px 12px; background-color: #f8fafc; color: #1e293b;">
                                    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width: 560px; margin: 0 auto; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; overflow: hidden;">
                                        <tr><td style="height: 5px; background-color: #2563eb;"></td></tr>
                                        <tr>
                                            <td style="padding: 28px 28px 24px;">
                                                <div style="text-align: center; margin-bottom: 16px;">
                                                    <img src="https://gigconnact.de/discoball.png" alt="GigConnAct" style="width: 52px; height: 52px; object-fit: contain;">
                                                </div>
                                                <h2 style="margin: 0 0 12px; font-size: 20px; color: #0f172a; text-align: center;">Freischaltung abgelehnt</h2>
                                                <p style="margin: 0 0 12px; font-size: 15px; line-height: 1.6; color: #334155;">Hallo ${orgContact.name},</p>
                                                <p style="margin: 0 0 22px; font-size: 15px; line-height: 1.6; color: #334155;"><strong>${musContact.actName}</strong> hat sich gegen eine Freischaltung der Kontaktdaten für dein Event <strong>„${evtTitleSafe}“</strong> entschieden. Schau gerne weiter auf dem Act-Markt vorbei oder prüfe deinen Vermittlungsservice!</p>
                                                <div style="text-align: center;">
                                                    <div style="margin-bottom: 10px;">
                                                        <a href="${actMarketUrl}" style="background-color: #2563eb; color: #ffffff; padding: 13px 20px; text-decoration: none; border-radius: 10px; font-weight: 700; font-size: 15px; display: inline-block; width: 290px; max-width: 100%; box-sizing: border-box; text-align: center;">Zum Act-Markt</a>
                                                    </div>
                                                    <div>
                                                        <a href="${vermUrl}" style="background-color: #eff6ff; color: #1d4ed8; border: 1.5px solid #93c5fd; padding: 12px 20px; text-decoration: none; border-radius: 10px; font-weight: 700; font-size: 15px; display: inline-block; width: 290px; max-width: 100%; box-sizing: border-box; text-align: center;">Zu den Vermittlungen</a>
                                                    </div>
                                                </div>
                                            </td>
                                        </tr>
                                        <tr><td style="padding: 14px 24px 18px; border-top: 1px solid #f1f5f9; text-align: center; font-size: 12px; color: #94a3b8;">GigConnAct<br>Deine Kontakte für Live-Musik und Events</td></tr>
                                    </table>
                                </div>
                            `
                        });
                    }

                    // 3. Admin-Info an info@gigconnact.de
                    await sendEmail({
                        to: 'info@gigconnact.de',
                        skipMirror: true,
                        subject: `[FREISCHALTUNG ABGELEHNT – ${declineSourceLabel.toUpperCase()}] ${musContact.actName} ↔ ${evtTitleSafe}`,
                        html: `
                            <div style="font-family: Arial, sans-serif; padding: 20px; color: #1e293b; max-width: 620px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #ffffff;">
                                <h2 style="color: #dc2626; margin-top: 0;">Kontaktfreischaltung nach Match abgelehnt ❌</h2>
                                <table style="width: 100%; border-collapse: collapse; font-size: 0.92rem;">
                                    <tr><td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0; color: #64748b; width: 170px;"><strong>Herkunft:</strong></td><td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0;"><strong>${declineSourceLabel}</strong></td></tr>
                                    <tr><td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0; color: #64748b;"><strong>Abgelehnt von (Musiker):</strong></td><td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0;">${musContact.actName} (${musContact.email || '—'})</td></tr>
                                    <tr><td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0; color: #64748b;"><strong>Veranstalter:</strong></td><td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0;">${orgContact.name} (${orgContact.email || '—'})</td></tr>
                                    <tr><td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0; color: #64748b;"><strong>Event:</strong></td><td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0;">${evtTitleSafe}${med.eventDate ? ` (${med.eventDate})` : ''}</td></tr>
                                    <tr><td style="padding: 8px 0; color: #64748b;"><strong>Mediation ID:</strong></td><td style="padding: 8px 0;">${mediationId}</td></tr>
                                </table>
                            </div>
                        `
                    });

                    return { success: true, status: 'declined' };
                }

                await medRef.update({
                    status: 'declined',
                    declinedAt: now,
                    updatedAt: now
                });

                const isRecipientMusician = med.initiatedBy === 'musician';
                const recipientEmail = isRecipientMusician ? musContact.email : orgContact.email;
                const recipientName = isRecipientMusician ? musContact.name : orgContact.name;
                const isAutoServiceDecline = Boolean(med.autoDispatched || med.autoDispatchedByMusician);
                const inquiryTitle = isAutoServiceDecline ? 'Vermittlungsanfrage abgelehnt' : 'Direkte Anfrage abgelehnt';
                const inquirySubjectNoun = isAutoServiceDecline ? 'Vermittlungsanfrage' : 'direkten Anfrage';
                const inquiryBodyNoun = isAutoServiceDecline ? 'Vermittlungsanfrage' : 'direkte Anfrage';
                const marketBtnLabel = isRecipientMusician ? 'Zum Gig-Markt' : 'Zum Act-Markt';
                const marketBtnUrl = isRecipientMusician ? `${cleanBaseUrl}/#/events` : `${cleanBaseUrl}/#/musicians`;
                const serviceBtnLabel = isAutoServiceDecline ? 'Status Kontaktvermittlungsservice' : 'Zum Kontaktvermittlungsservice';
                const serviceBtnUrl = (isRecipientMusician && !isAutoServiceDecline)
                    ? `${cleanBaseUrl}/#/vermittlungen?openAutopilot=1`
                    : `${cleanBaseUrl}/#/vermittlungen`;
                const primaryBg = isRecipientMusician ? '#7c3aed' : '#2563eb';
                const secBg = isRecipientMusician ? '#f5f3ff' : '#eff6ff';
                const secColor = isRecipientMusician ? '#6d28d9' : '#1d4ed8';
                const secBorder = isRecipientMusician ? '#c4b5fd' : '#93c5fd';

                if (recipientEmail) {
                    await sendEmail({
                        to: recipientEmail,
                        subject: `Update zu deiner ${inquirySubjectNoun}: ${med.eventName}`,
                        eventId: med.eventId,
                        musicianId: med.musicianId,
                        html: `
                            <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; padding: 20px 12px; background-color: #f8fafc; color: #1e293b;">
                                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width: 560px; margin: 0 auto; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; overflow: hidden;">
                                    <tr>
                                        <td style="height: 5px; background-color: ${primaryBg};"></td>
                                    </tr>
                                    <tr>
                                        <td style="padding: 28px 28px 24px;">
                                            <div style="text-align: center; margin-bottom: 16px;">
                                                <img src="https://gigconnact.de/discoball.png" alt="GigConnAct" style="width: 52px; height: 52px; object-fit: contain;">
                                            </div>
                                            <h2 style="margin: 0 0 12px; font-size: 20px; color: #0f172a; text-align: center;">${inquiryTitle}</h2>
                                            <p style="margin: 0 0 12px; font-size: 15px; line-height: 1.6; color: #334155;">Hallo ${recipientName},</p>
                                            <p style="margin: 0 0 22px; font-size: 15px; line-height: 1.6; color: #334155;">
                                                deine ${inquiryBodyNoun} für <strong>„${med.eventName}“</strong> wurde leider abgelehnt. Schau gerne weiter auf dem Markt vorbei oder prüfe deinen Kontaktvermittlungsservice!
                                            </p>
                                            <div style="text-align: center;">
                                                <div style="margin-bottom: 10px;">
                                                    <a href="${marketBtnUrl}" style="background-color: ${primaryBg}; color: #ffffff; padding: 13px 20px; text-decoration: none; border-radius: 10px; font-weight: 700; font-size: 15px; display: inline-block; width: 290px; max-width: 100%; box-sizing: border-box; text-align: center;">${marketBtnLabel}</a>
                                                </div>
                                                <div>
                                                    <a href="${serviceBtnUrl}" style="background-color: ${secBg}; color: ${secColor}; border: 1.5px solid ${secBorder}; padding: 12px 20px; text-decoration: none; border-radius: 10px; font-weight: 700; font-size: 15px; display: inline-block; width: 290px; max-width: 100%; box-sizing: border-box; text-align: center;">${serviceBtnLabel}</a>
                                                </div>
                                            </div>
                                        </td>
                                    </tr>
                                    <tr>
                                        <td style="padding: 14px 24px 18px; border-top: 1px solid #f1f5f9; text-align: center; font-size: 12px; color: #94a3b8;">
                                            GigConnAct<br>Deine Kontakte für Live-Musik und Events
                                        </td>
                                    </tr>
                                </table>
                            </div>
                        `
                    });
                }

                // Admin-Info an info@gigconnact.de bei jeder abgelehnten Anfrage
                const declineSourceLabel = (med.autoDispatched || med.autoDispatchedByMusician) ? 'Kontaktvermittlungsservice' : 'Direkte Anfrage';
                const declinerLabel = med.initiatedBy === 'musician'
                    ? `Veranstalter: ${orgContact.name} (${orgContact.email || '—'})`
                    : `Musiker: ${musContact.actName} (${musContact.email || '—'})`;
                const senderDeclinedLabel = med.initiatedBy === 'musician'
                    ? `Musiker: ${musContact.actName} (${musContact.email || '—'})`
                    : `Veranstalter: ${orgContact.name} (${orgContact.email || '—'})`;
                await sendEmail({
                    to: 'info@gigconnact.de',
                    skipMirror: true,
                    subject: `[ANFRAGE ABGELEHNT – ${declineSourceLabel.toUpperCase()}] ${musContact.actName} ↔ ${med.eventName || evt.name || 'Event'}`,
                    html: `
                        <div style="font-family: Arial, sans-serif; padding: 20px; color: #1e293b; max-width: 620px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #ffffff;">
                            <h2 style="color: #dc2626; margin-top: 0;">Anfrage abgelehnt ❌</h2>
                            <table style="width: 100%; border-collapse: collapse; font-size: 0.92rem;">
                                <tr><td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0; color: #64748b; width: 170px;"><strong>Herkunft:</strong></td><td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0;"><strong>${declineSourceLabel}</strong></td></tr>
                                <tr><td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0; color: #64748b;"><strong>Anfrage von:</strong></td><td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0;">${senderDeclinedLabel}</td></tr>
                                <tr><td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0; color: #64748b;"><strong>Abgelehnt von:</strong></td><td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0;">${declinerLabel}</td></tr>
                                <tr><td style="padding: 8px 0; color: #64748b;"><strong>Event:</strong></td><td style="padding: 8px 0;">${med.eventName || evt.name || '—'}${med.eventDate ? ` (${med.eventDate})` : ''}</td></tr>
                            </table>
                        </div>
                    `
                });

                return { success: true, status: 'declined' };
            }
        } catch (error) {
            if (error instanceof functions.https.HttpsError) throw error;
            console.error("Error in respondToPlatformInquiry:", error);
            throw new functions.https.HttpsError('internal', error.message || 'Fehler bei der Antwort auf die Anfrage.');
        }
    });

// 3A. STRIPE CHECKOUT SESSION ERSTELLEN (Nur Musiker, 25,00 € nach Match)
exports.createMediationCheckoutSession = functions
    .region('europe-west3')
    .runWith({ secrets: ['STRIPE_SECRET_KEY', 'RESEND_API_KEY'] })
    .https.onCall(async (data, context) => {
        if (!context.auth) {
            throw new functions.https.HttpsError('unauthenticated', 'Bitte melde dich an.');
        }

        const { mediationId, baseUrl } = data || {};
        if (!mediationId) {
            throw new functions.https.HttpsError('invalid-argument', 'Fehlende mediationId.');
        }

        const stripeKey = (process.env.STRIPE_SECRET_KEY || '').trim();
        if (!stripeKey) {
            throw new functions.https.HttpsError('failed-precondition', 'Stripe ist serverseitig noch nicht konfiguriert (STRIPE_SECRET_KEY fehlt).');
        }

        const uid = context.auth.uid;
        const userEmail = (context.auth.token && context.auth.token.email) || '';
        const isAdmin = isAdminEmail(userEmail);
        const cleanBaseUrl = sanitizeBaseUrl(baseUrl);

        try {
            const db = admin.firestore();
            const medRef = db.collection('mediations').doc(mediationId);
            const medDoc = await medRef.get();
            if (!medDoc.exists) {
                throw new functions.https.HttpsError('not-found', 'Match wurde nicht gefunden.');
            }
            const med = medDoc.data();

            if (med.status === 'unlocked' && med.paymentStatus === 'paid') {
                return { alreadyPaid: true, chatId: med.chatId || null };
            }
            if (med.status !== 'matched') {
                throw new functions.https.HttpsError('failed-precondition', 'Eine Freischaltung ist erst nach einem bestätigten Match möglich.');
            }

            const [musDoc, evtDoc] = await Promise.all([
                db.collection('musicians').doc(med.musicianId).get(),
                med.eventId ? db.collection('events').doc(med.eventId).get() : Promise.resolve(null)
            ]);
            const mus = musDoc.exists ? musDoc.data() : {};
            const evt = evtDoc && evtDoc.exists ? evtDoc.data() : {};
            const isMusicianOwner = med.musicianCreatorId === uid || mus.creatorId === uid || (userEmail && mus.email === userEmail);

            if (!isMusicianOwner && !isAdmin) {
                throw new functions.https.HttpsError('permission-denied', 'Nur der beteiligte Musiker kann die Kontaktvermittlungsgebühr bezahlen.');
            }

            // First-come, first-served: Nur für Vermittlungsservice-Anfragen prüfen
            if (med.eventId && med.autoDispatched === true) {
                const evtTarget = Number(evt.autoDispatchTargetOffers || evt.maxInquiries) || DEFAULT_EVENT_MAX_INQUIRIES;
                const evtUnlockedSnap = await db.collection('mediations')
                    .where('eventId', '==', med.eventId)
                    .where('status', '==', 'unlocked')
                    .get();
                let serviceUnlocked = 0;
                evtUnlockedSnap.forEach(d => {
                    const dm = d.data();
                    if (dm && dm.autoDispatched === true) serviceUnlocked++;
                });
                if (evt.autoDispatchStatus === 'completed' || serviceUnlocked >= evtTarget) {
                    await medRef.update({ status: 'closed_quota_reached', previousStatus: med.status || 'matched', closedAt: new Date().toISOString(), updatedAt: new Date().toISOString() }).catch(() => {});
                    throw new functions.https.HttpsError('failed-precondition', 'Keine Freischaltung mehr möglich – für dieses Event wurden bereits alle gewünschten Kontakte vermittelt.');
                }
            }

            // Falls der Musiker ein aktives Kontaktvermittlungsservice-Paket mit freiem Kontingent hat UND es eine Vermittlungsanfrage ist -> sofort ohne Stripe freischalten! (Bei direkten Anfragen immer 6,99 €!)
            const isAutoServiceCheckout = Boolean(med.autoDispatched === true || med.autoDispatchedByMusician === true);
            if (isAutoServiceCheckout && hasActiveMusicianAutopilotCredit(mus)) {
                const unlockRes = await unlockMediationAfterPayment(mediationId, {
                    id: 'autopilot_credit',
                    payment_intent: mus.autopilotPaymentIntentId || null,
                    unlockedViaAutopilot: true
                });
                await db.collection('musicians').doc(med.musicianId).set({
                    autopilotUnlocksUsed: admin.firestore.FieldValue.increment(1),
                    updatedAt: new Date().toISOString()
                }, { merge: true });
                return { alreadyPaid: true, unlockedViaAutopilot: true, chatId: unlockRes.chatId || null };
            }

            const Stripe = require('stripe');
            const stripe = Stripe(stripeKey);

            const musicianParam = med.musicianId ? `&musicianId=${encodeURIComponent(med.musicianId)}` : '';
            const waiverText = `Ich stimme der sofortigen Freischaltung der Kontaktdaten & Chatfunktion zu und nehme zur Kenntnis, dass mein Widerrufsrecht bei Ausführung erlischt ([AGB](${cleanBaseUrl}/#/agb)).`;
            const baseSessionPayload = {
                mode: 'payment',
                locale: 'de',
                customer_email: userEmail || undefined,
                payment_intent_data: {
                    description: `GigConnAct Kontaktfreischaltung – ${med.eventName || 'Event'}`,
                    statement_descriptor_suffix: 'KONTAKT'
                },
                line_items: [
                    {
                        price_data: {
                            currency: 'eur',
                            unit_amount: MEDIATION_FEE_CENTS,
                            product_data: {
                                name: `Kontaktvermittlungsgebühr – ${med.eventName || 'Event'}`,
                                description: 'Einmalige Gebühr zur Freischaltung der Kontaktdaten beider Parteien & Chatfunktion auf GigConnAct.'
                            }
                        },
                        quantity: 1
                    }
                ],
                metadata: {
                    mediationId: mediationId,
                    eventId: med.eventId || '',
                    musicianId: med.musicianId || '',
                    musicianCreatorId: med.musicianCreatorId || uid
                },
                success_url: `${cleanBaseUrl}/#/vermittlungen?tab=unlocked&payment=success&mediationId=${encodeURIComponent(mediationId)}${musicianParam}&session_id={CHECKOUT_SESSION_ID}`,
                cancel_url: `${cleanBaseUrl}/#/vermittlungen?tab=matches&payment=cancelled&mediationId=${encodeURIComponent(mediationId)}${musicianParam}`
            };

            let session;
            try {
                session = await stripe.checkout.sessions.create({
                    ...baseSessionPayload,
                    consent_collection: {
                        terms_of_service: 'required'
                    },
                    custom_text: {
                        terms_of_service_acceptance: {
                            message: waiverText
                        }
                    }
                });
            } catch (tosErr) {
                const msg = String((tosErr && tosErr.message) || '');
                if (msg.toLowerCase().includes('terms of service') || msg.toLowerCase().includes('consent_collection')) {
                    console.warn('Stripe ToS URL not yet configured in Dashboard; falling back to submit custom_text:', msg);
                    session = await stripe.checkout.sessions.create({
                        ...baseSessionPayload,
                        custom_text: {
                            submit: {
                                message: waiverText
                            }
                        }
                    });
                } else {
                    throw tosErr;
                }
            }

            await medRef.update({
                stripeSessionId: session.id,
                paymentStatus: 'pending',
                baseUrl: cleanBaseUrl,
                updatedAt: new Date().toISOString()
            });

            return { url: session.url, sessionId: session.id };
        } catch (error) {
            if (error instanceof functions.https.HttpsError) throw error;
            console.error("Error in createMediationCheckoutSession:", error);
            throw new functions.https.HttpsError('internal', error.message || 'Fehler beim Starten des Stripe-Checkouts.');
        }
    });

// 3B. VERIFY CHECKOUT SESSION (Sofort-Fallback bei Rückkehr von Stripe)
exports.verifyMediationCheckoutSession = functions
    .region('europe-west3')
    .runWith({ secrets: ['STRIPE_SECRET_KEY', 'RESEND_API_KEY'] })
    .https.onCall(async (data, context) => {
        if (!context.auth) {
            throw new functions.https.HttpsError('unauthenticated', 'Bitte melde dich an.');
        }

        const { mediationId, sessionId } = data || {};
        if (!mediationId || !sessionId) {
            throw new functions.https.HttpsError('invalid-argument', 'Fehlende mediationId oder sessionId.');
        }

        const stripeKey = (process.env.STRIPE_SECRET_KEY || '').trim();
        if (!stripeKey) {
            throw new functions.https.HttpsError('failed-precondition', 'Stripe ist serverseitig nicht konfiguriert.');
        }

        try {
            const Stripe = require('stripe');
            const stripe = Stripe(stripeKey);
            const session = await stripe.checkout.sessions.retrieve(sessionId);

            if (!session || session.payment_status !== 'paid') {
                return { success: false, paid: false };
            }

            const metaMedId = session.metadata && session.metadata.mediationId;
            if (metaMedId && metaMedId !== mediationId) {
                throw new functions.https.HttpsError('permission-denied', 'Checkout-Session passt nicht zur Vermittlung.');
            }

            const result = await unlockMediationAfterPayment(mediationId, session);
            return { success: true, paid: true, chatId: result.chatId };
        } catch (error) {
            if (error instanceof functions.https.HttpsError) throw error;
            console.error("Error in verifyMediationCheckoutSession:", error);
            throw new functions.https.HttpsError('internal', error.message || 'Fehler beim Prüfen der Zahlung.');
        }
    });

// 3C. STRIPE WEBHOOK (Serverseitige Freischaltung bei checkout.session.completed)
exports.stripeMediationWebhook = functions
    .region('europe-west3')
    .runWith({ secrets: ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'RESEND_API_KEY'] })
    .https.onRequest(async (req, res) => {
        if (req.method !== 'POST') {
            return res.status(405).send('Method Not Allowed');
        }

        const stripeKey = (process.env.STRIPE_SECRET_KEY || '').trim();
        const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
        if (!stripeKey || !webhookSecret) {
            console.error("Stripe webhook secrets missing.");
            return res.status(500).send('Stripe webhook not configured.');
        }

        const Stripe = require('stripe');
        const stripe = Stripe(stripeKey);
        const sig = req.headers['stripe-signature'];

        let event;
        try {
            event = stripe.webhooks.constructEvent(req.rawBody, sig, webhookSecret);
        } catch (err) {
            console.error("Stripe webhook signature verification failed:", err.message);
            return res.status(400).send(`Webhook Error: ${err.message}`);
        }

        try {
            if (event.type === 'checkout.session.completed') {
                const session = event.data.object;
                if (session && session.payment_status === 'paid') {
                    if (session.metadata && session.metadata.type === 'musician_autopilot' && session.metadata.musicianId && session.metadata.planId) {
                        await activateMusicianAutopilot(
                            admin.firestore(),
                            session.metadata.musicianId,
                            session.metadata.planId,
                            session.id,
                            session.payment_intent || null,
                            Number(session.metadata.targetInquiriesPerWave) || 10,
                            sanitizeBaseUrl(session.metadata.baseUrl)
                        );
                    } else if (session.metadata && session.metadata.mediationId) {
                        await unlockMediationAfterPayment(session.metadata.mediationId, session);
                    }
                }
            } else if (event.type === 'charge.refunded') {
                const charge = event.data.object;
                const refundsList = (charge && charge.refunds && Array.isArray(charge.refunds.data)) ? charge.refunds.data : [];
                for (const ref of refundsList) {
                    if (ref && ref.id && ref.amount > 0) {
                        await recordStripeRefundTransaction(admin.firestore(), {
                            refundId: ref.id,
                            paymentIntentId: charge.payment_intent || null,
                            chargeId: charge.id || null,
                            amountCents: ref.amount,
                            description: `Stripe-Rückerstattung${charge.description ? ` (${charge.description})` : ''}`,
                            dateIso: ref.created ? new Date(ref.created * 1000).toISOString() : new Date().toISOString()
                        });
                    }
                }
            } else if (event.type === 'refund.created' || event.type === 'charge.refund.updated') {
                const ref = event.data.object;
                if (ref && ref.id && ref.amount > 0 && ref.status !== 'failed' && ref.status !== 'canceled') {
                    await recordStripeRefundTransaction(admin.firestore(), {
                        refundId: ref.id,
                        paymentIntentId: ref.payment_intent || null,
                        chargeId: ref.charge || null,
                        amountCents: ref.amount,
                        description: 'Stripe-Rückerstattung',
                        dateIso: ref.created ? new Date(ref.created * 1000).toISOString() : new Date().toISOString()
                    });
                }
            }
            return res.status(200).json({ received: true });
        } catch (err) {
            console.error("Error processing stripeMediationWebhook:", err);
            return res.status(500).send('Internal Server Error');
        }
    });

// ============================================================================
// DOUBLE-OPT-IN VOR VERÖFFENTLICHUNG (Kein Konto/Profil/Event vor E-Mail-Klick)
// ============================================================================
const CONFIRM_ONBOARDING_ENDPOINT = 'https://europe-west3-gigconnact.cloudfunctions.net/confirmOnboardingHttp';

async function verifyEmailDomainHasMx(email) {
    const clean = String(email || '').trim().toLowerCase();
    const atIdx = clean.lastIndexOf('@');
    if (atIdx < 1 || atIdx === clean.length - 1) {
        return { valid: false, reason: 'Bitte gib eine gültige E-Mail-Adresse ein.' };
    }
    const domain = clean.slice(atIdx + 1);
    if (!domain.includes('.') || domain.startsWith('.') || domain.endsWith('.')) {
        return { valid: false, reason: 'Bitte gib eine gültige E-Mail-Domain ein.' };
    }
    const dns = require('dns').promises;
    try {
        const mxRecords = await dns.resolveMx(domain);
        if (Array.isArray(mxRecords) && mxRecords.length > 0) {
            return { valid: true };
        }
    } catch (mxErr) {
        if (mxErr && (mxErr.code === 'ENOTFOUND' || mxErr.code === 'NXDOMAIN')) {
            return {
                valid: false,
                reason: `Die E-Mail-Domain „${domain}“ existiert nicht. Bitte prüfe deine E-Mail-Adresse auf Tippfehler (z. B. .com statt .con).`
            };
        }
        // Fallback: RFC 5321 allows A/AAAA record if no MX record exists
        try {
            const aRecords = await dns.resolve4(domain);
            if (Array.isArray(aRecords) && aRecords.length > 0) {
                return { valid: true };
            }
        } catch (aErr) {
            if (aErr && (aErr.code === 'ENOTFOUND' || aErr.code === 'ENODATA' || aErr.code === 'NXDOMAIN')) {
                return {
                    valid: false,
                    reason: `Die E-Mail-Domain „${domain}“ kann keine E-Mails empfangen. Bitte prüfe deine E-Mail-Adresse auf Tippfehler.`
                };
            }
            // Transient DNS timeout/SERVFAIL: don't falsely block a valid user
            return { valid: true };
        }
    }
    return {
        valid: false,
        reason: `Die E-Mail-Domain „${domain}“ kann keine E-Mails empfangen. Bitte prüfe deine E-Mail-Adresse auf Tippfehler.`
    };
}

async function offloadBase64PhotosToStorage(photos, prefix = 'onboarding') {
    if (!Array.isArray(photos) || photos.length === 0) return [];
    const bucket = admin.storage().bucket();
    const results = [];
    for (let i = 0; i < photos.length; i++) {
        const p = photos[i];
        if (typeof p !== 'string' || !p.trim()) continue;
        const trimmed = p.trim();
        const match = trimmed.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
        if (!match) {
            results.push(trimmed);
            continue;
        }
        try {
            const mimeType = match[1];
            const ext = (mimeType.split('/')[1] || 'jpg').replace('jpeg', 'jpg').replace(/[^a-z0-9]/gi, '') || 'jpg';
            const buffer = Buffer.from(match[2], 'base64');
            const downloadToken = crypto.randomBytes(16).toString('hex');
            const filePath = `${prefix}/${Date.now()}_${i}_${crypto.randomBytes(4).toString('hex')}.${ext}`;
            const file = bucket.file(filePath);
            await file.save(buffer, {
                metadata: {
                    contentType: mimeType,
                    metadata: { firebaseStorageDownloadTokens: downloadToken }
                }
            });
            const url = `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(filePath)}?alt=media&token=${downloadToken}`;
            results.push(url);
        } catch (uploadErr) {
            console.error('[offloadBase64PhotosToStorage] Upload failed, skipping oversized base64 photo:', uploadErr.message);
        }
    }
    return results;
}

async function createPendingOnboardingConfirmation({ flowType, email, displayName, summaryTitle, payload, baseUrl }) {
    const mxCheck = await verifyEmailDomainHasMx(email);
    if (!mxCheck.valid) {
        throw new functions.https.HttpsError('invalid-argument', mxCheck.reason);
    }

    // Offload any base64 photos to Firebase Storage so Firestore's 1 MB document limit is never exceeded
    const safePayload = payload ? JSON.parse(JSON.stringify(payload)) : {};
    if (safePayload.eventData && Array.isArray(safePayload.eventData.photos) && safePayload.eventData.photos.some(p => typeof p === 'string' && p.startsWith('data:image/'))) {
        safePayload.eventData.photos = await offloadBase64PhotosToStorage(safePayload.eventData.photos, 'events/pending');
    }
    if (safePayload.musicianData && Array.isArray(safePayload.musicianData.photos) && safePayload.musicianData.photos.some(p => typeof p === 'string' && p.startsWith('data:image/'))) {
        safePayload.musicianData.photos = await offloadBase64PhotosToStorage(safePayload.musicianData.photos, 'musicians/pending');
    }

    const db = admin.firestore();
    const token = crypto.randomBytes(32).toString('hex');
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + 48 * 60 * 60 * 1000).toISOString();
    const cleanBaseUrl = sanitizeBaseUrl(baseUrl);
    const confirmUrl = `${CONFIRM_ONBOARDING_ENDPOINT}?token=${encodeURIComponent(token)}`;

    await db.collection('pendingEmailConfirmations').doc(token).set({
        token,
        flowType,
        email,
        displayName: displayName || '',
        summaryTitle: summaryTitle || '',
        payload: safePayload,
        baseUrl: cleanBaseUrl,
        status: 'pending',
        createdAt: nowIso,
        expiresAt: expiresIso
    });

    const isMusicianFlow = flowType === 'musician_autopilot';
    const isPaidMusicianPackage = isMusicianFlow && payload && payload.planId && payload.planId !== 'free';
    const isOrganizerService = flowType === 'organizer_automatch';
    const accentColor = isMusicianFlow ? '#7c3aed' : '#2563eb';

    let actionDescription = `dein Event <strong>„${summaryTitle || 'Dein Event'}“</strong> auf GigConnAct zu veröffentlichen und deine direkte Anfrage zu senden`;
    let ctaLabel = 'E-Mail bestätigen &amp; direkte Anfrage senden';
    let footerNote = 'Vor deiner Bestätigung wird <strong>kein Benutzerkonto und kein Profil/Event</strong> erstellt oder veröffentlicht.';

    if (isPaidMusicianPackage) {
        actionDescription = `deine Buchung für den <strong>Kontaktvermittlungsservice für Musiker</strong> (<strong>„${summaryTitle || 'Dein Profil'}“</strong>) fortzusetzen`;
        ctaLabel = 'E-Mail bestätigen &amp; weiter zur Buchung';
        footerNote = 'Vor deiner Bestätigung wird <strong>kein Benutzerkonto und kein Profil</strong> erstellt oder veröffentlicht. Nach dem Klick wirst du direkt zur sicheren Stripe-Buchung weitergeleitet.';
    } else if (isMusicianFlow) {
        actionDescription = `dein kostenloses Musiker-Profil <strong>„${summaryTitle || 'Dein Profil'}“</strong> auf GigConnAct zu veröffentlichen`;
        ctaLabel = 'E-Mail jetzt bestätigen &amp; veröffentlichen';
    } else if (isOrganizerService) {
        actionDescription = `den kostenlosen <strong>Kontaktvermittlungsservice</strong> für dein Event <strong>„${summaryTitle || 'Dein Event'}“</strong> zu starten`;
        ctaLabel = 'E-Mail bestätigen &amp; Service starten';
    }

    await sendEmail({
        to: email,
        subject: 'Bitte bestätige deine E-Mail-Adresse bei GigConnAct ✅',
        skipMirror: true,
        category: 'transactional',
        throwOnError: true,
        html: `
            <div style="font-family: Arial, sans-serif; padding: 24px; color: #1e293b; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 14px; background: #ffffff;">
                <div style="text-align: center; margin-bottom: 18px;">
                    <img src="https://gigconnact.de/discoball.png" alt="GigConnAct" style="width: 58px; height: 58px; object-fit: contain;">
                </div>
                <h2 style="color: ${accentColor}; margin-top: 0; text-align: center;">E-Mail-Adresse bestätigen ✅</h2>
                <p>Hallo ${displayName || 'Nutzer'},</p>
                <p>vielen Dank für deine Angaben bei <strong>GigConnAct</strong>! Um ${actionDescription}, bestätige bitte kurz mit einem Klick deine E-Mail-Adresse:</p>
                <p style="text-align: center; margin: 26px 0;">
                    <a href="${confirmUrl}" style="background: ${accentColor}; color: #ffffff; padding: 14px 26px; text-decoration: none; border-radius: 10px; font-weight: bold; display: inline-block; font-size: 15px;">${ctaLabel}</a>
                </p>
                <p style="font-size: 0.84rem; color: #64748b; line-height: 1.55;">
                    ${footerNote}<br>
                    Falls du diese Anfrage nicht selbst gestellt hast, kannst du diese E-Mail einfach ignorieren – der Link verfällt automatisch nach 48 Stunden.
                </p>
            </div>
        `
    });

    return {
        success: true,
        requiresEmailConfirmation: true,
        email: email
    };
}

// ============================================================================
// PASSWORTLOSES VERANSTALTER-ONBOARDING ("Event-First" + Magic-Link)
// ============================================================================
async function runCreateOrganizerEventPasswordless(data, { markEmailVerified = false } = {}) {
    const { eventData, organizerContact, targetMusicianId, baseUrl } = data || {};
    const emailRaw = organizerContact && organizerContact.email ? String(organizerContact.email).trim().toLowerCase() : '';
    const nameRaw = organizerContact && organizerContact.name ? String(organizerContact.name).trim() : '';
    const phoneRaw = organizerContact && organizerContact.phone ? String(organizerContact.phone).trim() : '';

    const cleanBaseUrl = sanitizeBaseUrl(baseUrl);
    const db = admin.firestore();
    const now = new Date().toISOString();

    let userRecord = null;
    let isNewAccount = false;

    try {
        userRecord = await admin.auth().getUserByEmail(emailRaw);
        if (markEmailVerified && !userRecord.emailVerified) {
            await admin.auth().updateUser(userRecord.uid, { emailVerified: true }).catch(() => {});
        }
    } catch (lookupErr) {
        if (lookupErr.code === 'auth/user-not-found') {
            isNewAccount = true;
            userRecord = await admin.auth().createUser({
                email: emailRaw,
                displayName: nameRaw,
                emailVerified: Boolean(markEmailVerified)
            });
        } else {
            throw lookupErr;
        }
    }
    return { userRecord, isNewAccount, emailRaw, nameRaw, phoneRaw, eventData, targetMusicianId, cleanBaseUrl, db, now };
}

exports.createOrganizerEventPasswordless = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .https.onCall(async (data, context) => {
        const { eventData, organizerContact, targetMusicianId, baseUrl } = data || {};
        const emailRaw = organizerContact && organizerContact.email ? String(organizerContact.email).trim().toLowerCase() : '';
        const nameRaw = organizerContact && organizerContact.name ? String(organizerContact.name).trim() : '';
        const phoneRaw = organizerContact && organizerContact.phone ? String(organizerContact.phone).trim() : '';

        if (!emailRaw || !emailRaw.includes('@')) {
            throw new functions.https.HttpsError('invalid-argument', 'Bitte gib eine gültige E-Mail-Adresse an.');
        }
        if (!nameRaw) {
            throw new functions.https.HttpsError('invalid-argument', 'Bitte gib deinen Namen an.');
        }
        if (!eventData || !eventData.location) {
            throw new functions.https.HttpsError('invalid-argument', 'Bitte gib mindestens den Ort deines Events an.');
        }

        const authEmail = context.auth && context.auth.token && context.auth.token.email
            ? String(context.auth.token.email).trim().toLowerCase()
            : '';
        if (!authEmail || authEmail !== emailRaw) {
            try {
                const summaryTitle = (eventData.name && String(eventData.name).trim()) || `${eventData.eventType || 'Event'} in ${eventData.location}`;
                return await createPendingOnboardingConfirmation({
                    flowType: 'organizer_passwordless',
                    email: emailRaw,
                    displayName: nameRaw,
                    summaryTitle,
                    payload: { eventData, organizerContact, targetMusicianId, baseUrl },
                    baseUrl
                });
            } catch (pendErr) {
                console.error('Error creating pending confirmation (organizer_passwordless):', pendErr);
                throw new functions.https.HttpsError('internal', pendErr.message || 'Fehler beim Senden des Bestätigungslinks.');
            }
        }

        return await executeOrganizerEventPasswordlessCore({ eventData, organizerContact, targetMusicianId, baseUrl }, { markEmailVerified: true });
    });

async function executeOrganizerEventPasswordlessCore(data, { markEmailVerified = false } = {}) {
        const { eventData, organizerContact, targetMusicianId, baseUrl } = data || {};
        const emailRaw = organizerContact && organizerContact.email ? String(organizerContact.email).trim().toLowerCase() : '';
        const nameRaw = organizerContact && organizerContact.name ? String(organizerContact.name).trim() : '';
        const phoneRaw = organizerContact && organizerContact.phone ? String(organizerContact.phone).trim() : '';

        const cleanBaseUrl = sanitizeBaseUrl(baseUrl);
        const db = admin.firestore();
        const now = new Date().toISOString();

        try {
            let userRecord = null;
            let isNewAccount = false;

            try {
                userRecord = await admin.auth().getUserByEmail(emailRaw);
                if (markEmailVerified && !userRecord.emailVerified) {
                    await admin.auth().updateUser(userRecord.uid, { emailVerified: true }).catch(() => {});
                }
            } catch (lookupErr) {
                if (lookupErr.code === 'auth/user-not-found') {
                    isNewAccount = true;
                    userRecord = await admin.auth().createUser({
                        email: emailRaw,
                        displayName: nameRaw,
                        emailVerified: Boolean(markEmailVerified)
                    });
                } else {
                    throw lookupErr;
                }
            }

            const uid = userRecord.uid;
            const eventId = `evt_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

            // Minimales Veranstalter-User-Dokument anlegen/ergänzen (Kontaktdaten geschützt im User-Doc)
            const nameParts = nameRaw.split(/\s+/);
            const firstName = nameParts[0] || nameRaw;
            const lastName = nameParts.slice(1).join(' ');

            const userDocRef = db.collection('users').doc(uid);
            const existingUserDoc = await userDocRef.get();
            if (!existingUserDoc.exists) {
                await userDocRef.set({
                    id: uid,
                    role: 'organizer',
                    email: emailRaw,
                    firstName: firstName,
                    lastName: lastName,
                    contactName: nameRaw,
                    phone: phoneRaw,
                    profileId: eventId,
                    passwordlessOrganizer: true,
                    createdAt: now,
                    updatedAt: now
                });
            } else {
                const uUpdate = { updatedAt: now };
                if (!existingUserDoc.data().profileId) uUpdate.profileId = eventId;
                if (phoneRaw && !existingUserDoc.data().phone) uUpdate.phone = phoneRaw;
                await userDocRef.update(uUpdate);
            }

            // Event-Dokument mit den 10 Kriterien (OHNE Klarnamen / E-Mail / Telefon im öffentlichen Event)
            const eventTitle = (eventData.name && String(eventData.name).trim()) || `${eventData.eventType || 'Event'} in ${eventData.location}`;
            const datesArr = Array.isArray(eventData.dates) && eventData.dates.length > 0 ? eventData.dates : (eventData.date ? [eventData.date] : []);
            const eventTypesArr = Array.isArray(eventData.eventTypes) && eventData.eventTypes.length > 0 ? eventData.eventTypes : [eventData.eventType || 'Hochzeit'];
            const photosArr = Array.isArray(eventData.photos) ? eventData.photos : [];
            const eventRecord = {
                id: eventId,
                creatorId: uid,
                name: eventTitle,
                title: eventTitle,
                type: eventTypesArr[0] || 'Hochzeit',
                eventType: eventTypesArr[0] || 'Hochzeit',
                eventTypes: eventTypesArr,
                location: String(eventData.location).trim(),
                locations: [String(eventData.location).trim()],
                date: datesArr[0] || '',
                dates: datesArr,
                startTime: eventData.startTime || '18:00',
                endTime: eventData.endTime || '22:00',
                budget: Number(eventData.maxBudget || eventData.budget) || 0,
                minBudget: Number(eventData.minBudget || eventData.budget) || 0,
                maxBudget: Number(eventData.maxBudget || eventData.budget) || 0,
                duration: Number(eventData.maxDuration || eventData.duration) || 3,
                minDuration: Number(eventData.minDuration || eventData.duration) || 1,
                maxDuration: Number(eventData.maxDuration || eventData.duration) || 3,
                minPublikum: Number(eventData.minPublikum) || 50,
                maxPublikum: Number(eventData.maxPublikum) || 150,
                genres: Array.isArray(eventData.genres) && eventData.genres.length > 0 ? eventData.genres : ['Pop'],
                musicianTypes: Array.isArray(eventData.musicianTypes) && eventData.musicianTypes.length > 0 ? eventData.musicianTypes : ['Band'],
                instruments: Array.isArray(eventData.instruments) ? eventData.instruments : [],
                technik: Array.isArray(eventData.technik) && eventData.technik.length > 0 ? eventData.technik : ['nach Vereinbarung'],
                description: eventData.description ? String(eventData.description).trim() : '',
                photos: photosArr,
                image: photosArr[0] || '',
                organizerType: eventData.organizerType || 'Privater Veranstalter',
                inquiryCount: 0,
                maxInquiries: Number(eventData.maxInquiries) || DEFAULT_EVENT_MAX_INQUIRIES,
                isActive: true,
                isOnline: true,
                createdAt: now,
                updatedAt: now
            };

            await db.collection('events').doc(eventId).set(eventRecord);

            // Optional: Direkt die Anfrage an den ausgewählten Musiker erstellen
            let createdMediationId = null;
            if (targetMusicianId) {
                const musDoc = await db.collection('musicians').doc(targetMusicianId).get();
                if (musDoc.exists) {
                    const mus = musDoc.data();
                    const musLimit = Number(mus.maxInquiries) || DEFAULT_MUSICIAN_MAX_INQUIRIES;
                    const musCount = Number(mus.inquiryCount) || 0;
                    if (musCount < musLimit) {
                        createdMediationId = `med_pair_${targetMusicianId}_${eventId}`;
                        await db.collection('mediations').doc(createdMediationId).set({
                            id: createdMediationId,
                            platformFlow: true,
                            eventId: eventId,
                            musicianId: targetMusicianId,
                            eventCreatorId: uid,
                            musicianCreatorId: mus.creatorId || null,
                            initiatedBy: 'organizer',
                            eventName: eventTitle,
                            eventDate: eventRecord.date,
                            eventLocation: eventRecord.location,
                            eventBudget: eventRecord.budget || null,
                            musicianName: mus.name || mus.title || 'Musiker',
                            status: 'requested',
                            paymentStatus: 'unpaid',
                            chatId: null,
                            unlockedContacts: null,
                            baseUrl: cleanBaseUrl,
                            createdAt: now,
                            updatedAt: now
                        });

                        await db.collection('musicians').doc(targetMusicianId).set({
                            inquiryCount: admin.firestore.FieldValue.increment(1),
                            maxInquiries: musLimit
                        }, { merge: true });

                        const musContact = await resolveMusicianContactInfo(db, mus, mus.creatorId);
                        if (musContact.email) {
                            const inboxLink = `${cleanBaseUrl}/#/vermittlungen?tab=requests`;
                            await sendEmail({
                                to: musContact.email,
                                eventId,
                                musicianId: targetMusicianId,
                                subject: `Neue direkte Event-Anfrage erhalten: ${eventTitle} 🎸`,
                                html: `
                                    <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #fafafa;">
                                        <h2 style="color: #7c3aed; margin-top: 0;">Neue direkte Event-Anfrage erhalten 🎸</h2>
                                        <p>Hallo ${musContact.name},</p>
                                        <p>ein Veranstalter hat eine direkte Anfrage für das Event <strong>"${eventTitle}"</strong> in <strong>${eventRecord.location}</strong> an dich gesendet.</p>
                                        <p>Schau dir jetzt alle Event-Kriterien auf GigConnAct an und akzeptiere die direkte Anfrage, um ein Match zu erstellen.</p>
                                        <p style="text-align: center; margin-top: 24px;">
                                            <a href="${inboxLink}" style="background: #7c3aed; color: #fff; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">Direkte Anfrage ansehen</a>
                                        </p>
                                    </div>
                                `
                            });
                        }

                        await sendEmail({
                            to: 'info@gigconnact.de',
                            skipMirror: true,
                            subject: `[NEUE ANFRAGE – VERANSTALTER → MUSIKER (PASSWORTLOS)] ${nameRaw} → ${musContact.actName}`,
                            html: `
                                <div style="font-family: Arial, sans-serif; padding: 20px; color: #1e293b; max-width: 620px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #ffffff;">
                                    <h2 style="color: #2563eb; margin-top: 0;">Neue direkte Anfrage (passwortlos) 📩</h2>
                                    <p><strong>Veranstalter:</strong> ${nameRaw} (${emailRaw})</p>
                                    <p><strong>Event:</strong> ${eventTitle} (${eventRecord.location || '—'})</p>
                                    <p><strong>Angefragter Musiker:</strong> ${musContact.actName} (${musContact.email || '—'})</p>
                                    <p><strong>Mediation ID:</strong> ${createdMediationId}</p>
                                </div>
                            `
                        });
                    }
                }
            }

            // 1-Klick Magic-Link an den Veranstalter senden (für Rückkehr & Gerätewechsel)
            const actionCodeSettings = {
                url: `${cleanBaseUrl}/?email=${encodeURIComponent(emailRaw)}&role=organizer`,
                handleCodeInApp: true
            };
            const magicLink = await admin.auth().generateSignInWithEmailLink(emailRaw, actionCodeSettings);
            await sendEmail({
                to: emailRaw,
                subject: targetMusicianId
                    ? `Deine direkte Anfrage wurde gesendet – dein persönlicher GigConnAct-Zugang 🎵`
                    : `Dein Event ist online – dein persönlicher GigConnAct-Zugang 🎵`,
                html: `
                    <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #fafafa;">
                        <h2 style="color: #2563eb; margin-top: 0;">Dein Event auf GigConnAct 🎵</h2>
                        <p>Hallo ${nameRaw},</p>
                        <p>${targetMusicianId ? 'deine direkte Anfrage wurde erfolgreich gesendet und dein Event wurde hinterlegt.' : 'dein Event wurde erfolgreich auf GigConnAct eingestellt.'}</p>
                        <p>Über diesen persönlichen 1-Klick-Link kommst du jederzeit – auch von einem anderen Gerät – wieder zu deinen gesendeten Anfragen, Matches und freigeschalteten Chats (ganz ohne Passwort):</p>
                        <p style="text-align: center; margin-top: 24px;">
                            <a href="${magicLink}" style="background: #2563eb; color: #fff; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">Zu meinen Anfragen &amp; Matches</a>
                        </p>
                        <p style="font-size: 0.82rem; color: #64748b; margin-top: 20px;">Deine Kontaktdaten bleiben geschützt und werden erst freigegeben, nachdem du ein Match bestätigt und der Musiker die Vermittlung abgeschlossen hat.</p>
                    </div>
                `
            });

            // Sicherheitsregel: Nur für neu angelegte Accounts sofortigen Custom-Token für nahtlosen Auto-Login ausgeben
            let customToken = null;
            if (isNewAccount) {
                try {
                    customToken = await admin.auth().createCustomToken(uid);
                } catch (ctErr) {
                    console.warn('[executeOrganizerEventPasswordlessCore] createCustomToken failed (non-fatal):', ctErr.message);
                }
            }

            return {
                success: true,
                eventId: eventId,
                mediationId: createdMediationId,
                isNewAccount: isNewAccount,
                customToken: customToken
            };
        } catch (error) {
            if (error instanceof functions.https.HttpsError) throw error;
            console.error("Error in createOrganizerEventPasswordless:", error);
            throw new functions.https.HttpsError('internal', error.message || 'Fehler beim Speichern des Events.');
        }
}

// ============================================================================
// VERANSTALTER-KONTAKTVERMITTLUNGSSERVICE (AUTO-DISPATCH AN TOP-N MATCHES)
// - Sofortiger Versand an die besten Top-N Musiker (rein nach Match-Score, keine Bevorzugung)
// - Laufzeit: 4 Wochen (28 Tage) bzw. bis Event-Datum
// - Nachrücken: Alle 7 Tage werden die nächstbesten Musiker angefragt, falls Ziel noch nicht erreicht
// ============================================================================

async function dispatchAutoMatchWaveForEvent(db, eventId, eventRecord, targetCount, cleanBaseUrl, waveNumber = 1) {
    const now = new Date().toISOString();

    // 1. Bereits kontaktierte Musiker für dieses Event ermitteln (niemals doppelt anfragen)
    //    UND bereits bestehende offene eingehende Musiker-Anfragen (Score > 70 %) sofort automatisch annehmen!
    const existingMedsSnap = await db.collection('mediations')
        .where('eventId', '==', eventId)
        .get();
    const alreadyContactedMusicianIds = new Set();
    const openIncomingFromMusicians = [];
    existingMedsSnap.forEach(doc => {
        const m = { id: doc.id, ...doc.data() };
        if (m && m.musicianId) alreadyContactedMusicianIds.add(m.musicianId);
        if (m && m.status === 'requested' && m.initiatedBy === 'musician' && m.musicianId) {
            openIncomingFromMusicians.push({ ref: doc.ref, data: m });
        }
    });

    // 1b. Bestehende offene eingehende Top-Fit-Anfragen (> 70 %) automatisch annehmen
    for (const inc of openIncomingFromMusicians) {
        try {
            const freshEvtIncSnap = await db.collection('events').doc(eventId).get();
            const freshEvtInc = freshEvtIncSnap.exists ? { id: eventId, ...freshEvtIncSnap.data() } : eventRecord;
            if (!await hasActiveOrganizerAutoDispatchCredit(db, eventId, freshEvtInc)) {
                break;
            }
            const incMusSnap = await db.collection('musicians').doc(inc.data.musicianId).get();
            if (!incMusSnap.exists) continue;
            const incMus = { id: inc.data.musicianId, ...incMusSnap.data() };
            if (!isMusicianActive(incMus)) continue;

            const incScore = calculateMatch(incMus, freshEvtInc, 'organizer');
            const effectiveScore = Math.max(incScore, Number(inc.data.matchScore) || 0);
            if (effectiveScore <= 70) continue;

            await inc.ref.update({
                status: 'matched',
                matchedAt: now,
                autoDispatched: true,
                autoAcceptedByOrganizer: true,
                matchScore: effectiveScore,
                updatedAt: now
            });

            if (hasActiveMusicianAutopilotCredit(incMus)) {
                await unlockMediationAfterPayment(inc.data.id, {
                    id: 'autopilot_credit',
                    payment_intent: incMus.autopilotPaymentIntentId || null,
                    unlockedViaAutopilot: true
                });
                await db.collection('musicians').doc(incMus.id).set({
                    autopilotUnlocksUsed: admin.firestore.FieldValue.increment(1),
                    updatedAt: new Date().toISOString()
                }, { merge: true });
            } else {
                const matchesLinkInc = `${cleanBaseUrl}/#/vermittlungen?tab=matches`;
                const musContactInc = await resolveMusicianContactInfo(db, incMus, incMus.creatorId);
                if (musContactInc.email) {
                    await sendEmail({
                        to: musContactInc.email,
                        subject: `Sofort-Match! Jetzt Kontaktdaten für „${freshEvtInc.name || freshEvtInc.title || 'Event'}“ freischalten 🎉`,
                        eventId,
                        musicianId: incMus.id,
                        html: `
                            <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #fafafa;">
                                <h2 style="color: #7c3aed; margin-top: 0;">Ihr habt ein Match! 🎉</h2>
                                <p>Hallo ${musContactInc.name},</p>
                                <p>deine Anfrage für das Event <strong>„${freshEvtInc.name || freshEvtInc.title || 'Event'}“</strong> wurde über den Veranstalter-Vermittlungsservice angenommen!</p>
                                <p>Sobald du die Kontaktdaten für einmalig <strong>${MEDIATION_FEE_DISPLAY}</strong> freischaltest, werden die Kontaktdaten beider Parteien sowie der Chat sofort freigegeben.</p>
                                <p style="text-align: center; margin-top: 24px;">
                                    <a href="${matchesLinkInc}" style="background: #fef9c3; color: #854d0e; border: 1.5px solid #eab308; padding: 12px 24px; text-decoration: none; border-radius: 10px; font-weight: bold; display: inline-block;">Kontaktdaten freischalten</a>
                                </p>
                            </div>
                        `
                    }).catch(() => {});
                }
            }
        } catch (incErr) {
            console.warn(`[dispatchAutoMatchWaveForEvent] Auto-accept existing request ${inc.data.id} failed:`, incErr.message);
        }
    }

    // 2. ALLE aktiven echten Top-Acts (Matching Score > 70 %) laden und anfragen
    const musiciansSnap = await db.collection('musicians').get();
    const candidates = [];
    musiciansSnap.forEach(doc => {
        const mus = { id: doc.id, ...doc.data() };
        if (!isMusicianActive(mus)) return;
        if (alreadyContactedMusicianIds.has(mus.id)) return;
        // Nur echte Demo-Platzhalter überspringen (eigene/reale Musiker-Profile wie MIAMI PINK immer matchen!)
        if (mus.isDemo === true || mus.creatorId === 'info-gigconnact-admin') return;

        // Musiker-Anfragenlimit prüfen (Standard: 100)
        const musLimit = Number(mus.maxInquiries) || DEFAULT_MUSICIAN_MAX_INQUIRIES;
        const musCount = Number(mus.inquiryCount) || 0;
        if (musCount >= musLimit) return;

        const score = calculateMatch(mus, eventRecord, 'organizer');
        if (score > 70) {
            candidates.push({ mus, score, musLimit });
        }
    });

    // Sortierung: höchster Match-Score zuerst (rein objektiv) – alle Top-Acts (> 70 %) werden angefragt
    candidates.sort((a, b) => b.score - a.score);

    const selected = candidates;
    const dispatchedMusicianIds = [];
    const eventTitle = eventRecord.name || eventRecord.title || 'Event';
    const inboxLink = `${cleanBaseUrl}/#/vermittlungen?tab=requests`;

    for (const item of selected) {
        // Prüfen, ob das Event-Kontingent während dieser Schleife bereits voll wurde
        const freshEvtSnap = await db.collection('events').doc(eventId).get();
        const freshEvt = freshEvtSnap.exists ? freshEvtSnap.data() : eventRecord;
        if (freshEvt && (freshEvt.autoDispatchEnabled === false || freshEvt.autoDispatchStatus === 'completed')) {
            break;
        }

        const { mus, score, musLimit } = item;
        const mediationId = `med_pair_${mus.id}_${eventId}`;
        const medRef = db.collection('mediations').doc(mediationId);

        const existingMed = await medRef.get();
        if (existingMed.exists) continue;

        const freshMusSnap = await db.collection('musicians').doc(mus.id).get();
        const freshMus = freshMusSnap.exists ? { id: mus.id, ...freshMusSnap.data() } : mus;
        const musAutoAccepts = hasActiveMusicianAutopilotCredit(freshMus);

        await medRef.set({
            id: mediationId,
            platformFlow: true,
            eventId: eventId,
            musicianId: mus.id,
            eventCreatorId: eventRecord.creatorId || null,
            musicianCreatorId: mus.creatorId || null,
            initiatedBy: 'organizer',
            autoDispatched: true,
            ...(musAutoAccepts ? { autoDispatchedByMusician: true, autoAcceptedByMusician: true } : {}),
            autoDispatchWave: waveNumber,
            matchScore: score,
            eventName: eventTitle,
            eventDate: eventRecord.date || '',
            eventLocation: eventRecord.location || '',
            eventBudget: eventRecord.budget || eventRecord.maxBudget || null,
            musicianName: mus.name || mus.title || 'Musiker',
            status: musAutoAccepts ? 'matched' : 'requested',
            ...(musAutoAccepts ? { matchedAt: now } : {}),
            paymentStatus: 'unpaid',
            chatId: null,
            unlockedContacts: null,
            baseUrl: cleanBaseUrl,
            createdAt: now,
            updatedAt: now
        });

        await db.collection('musicians').doc(mus.id).set({
            inquiryCount: admin.firestore.FieldValue.increment(1),
            maxInquiries: musLimit
        }, { merge: true });

        dispatchedMusicianIds.push(mus.id);

        if (musAutoAccepts) {
            try {
                await unlockMediationAfterPayment(mediationId, {
                    id: 'autopilot_credit',
                    payment_intent: freshMus.autopilotPaymentIntentId || null,
                    unlockedViaAutopilot: true
                });
                await db.collection('musicians').doc(mus.id).set({
                    autopilotUnlocksUsed: admin.firestore.FieldValue.increment(1),
                    updatedAt: new Date().toISOString()
                }, { merge: true });
            } catch (autoUnlockErr) {
                console.warn(`Auto-accept unlock failed for ${mediationId}:`, autoUnlockErr.message);
            }
            continue;
        }

        try {
            const musContact = await resolveMusicianContactInfo(db, mus, mus.creatorId);
            const musProfileName = mus.name || mus.title || 'Dein Profil';
            const musInboxLink = `${inboxLink}&musicianId=${encodeURIComponent(mus.id)}`;
            if (musContact.email) {
                await sendEmail({
                    to: musContact.email,
                    musicianId: mus.id,
                    subject: `Neue Vermittlungsanfrage für ${musProfileName}: ${eventTitle} 🎸`,
                    html: `
                        <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #fafafa;">
                            <h2 style="color: #7c3aed; margin-top: 0;">Neue Vermittlungsanfrage erhalten 🎸</h2>
                            <p>Hallo ${musContact.name},</p>
                            <p>dein Musiker-Profil <strong>„${musProfileName}“</strong> hat eine Vermittlungsanfrage für das Event <strong>„${eventTitle}“</strong>${eventRecord.location ? ` in <strong>${eventRecord.location}</strong>` : ''} erhalten!</p>
                            <p>Schau dir jetzt alle Event-Kriterien auf GigConnAct an und nimm die Vermittlungsanfrage an, wenn das Event für dich passt.</p>
                            <p style="text-align: center; margin-top: 24px;">
                                <a href="${musInboxLink}" style="background: #7c3aed; color: #fff; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">Vermittlungsanfrage ansehen</a>
                            </p>
                        </div>
                    `
                });
            }
        } catch (mailErr) {
            console.warn(`Auto-dispatch email failed for musician ${mus.id}:`, mailErr.message);
        }
    }

    if (dispatchedMusicianIds.length > 0) {
        const dispatchedSummary = selected
            .filter(item => dispatchedMusicianIds.includes(item.mus.id))
            .map(item => `<li><strong>${item.mus.name || item.mus.title || item.mus.id}</strong> (${item.score}% Score)</li>`)
            .join('');
        await sendEmail({
            to: 'info@gigconnact.de',
            skipMirror: true,
            subject: `[VERMITTLUNGSSERVICE – WELLE ${waveNumber}] ${eventTitle} → ${dispatchedMusicianIds.length} Musiker`,
            html: `
                <div style="font-family: Arial, sans-serif; padding: 20px; color: #1e293b; max-width: 620px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #ffffff;">
                    <h2 style="color: #2563eb; margin-top: 0;">Vermittlungsservice für Veranstalter – Welle ${waveNumber} 📩</h2>
                    <p><strong>Event:</strong> ${eventTitle}${eventRecord.location ? ` (${eventRecord.location})` : ''}</p>
                    <p><strong>Angefragte Musiker (${dispatchedMusicianIds.length}):</strong></p>
                    <ul>${dispatchedSummary}</ul>
                </div>
            `
        }).catch(() => {});
    }

    return {
        dispatchedCount: dispatchedMusicianIds.length,
        dispatchedMusicianIds
    };
}

exports.createAutoMatchEventRequest = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .https.onCall(async (data, context) => {
        const { eventData, organizerContact, targetOfferCount, baseUrl } = data || {};
        const emailRaw = organizerContact && organizerContact.email ? String(organizerContact.email).trim().toLowerCase() : '';
        const nameRaw = organizerContact && organizerContact.name ? String(organizerContact.name).trim() : '';

        if (!emailRaw || !emailRaw.includes('@')) {
            throw new functions.https.HttpsError('invalid-argument', 'Bitte gib eine gültige E-Mail-Adresse an.');
        }
        if (!nameRaw) {
            throw new functions.https.HttpsError('invalid-argument', 'Bitte gib deinen Namen an.');
        }
        if (!eventData || !eventData.location) {
            throw new functions.https.HttpsError('invalid-argument', 'Bitte gib mindestens den Ort deines Events an.');
        }

        const authEmail = context.auth && context.auth.token && context.auth.token.email
            ? String(context.auth.token.email).trim().toLowerCase()
            : '';
        if (!authEmail || authEmail !== emailRaw) {
            try {
                const summaryTitle = (eventData.name && String(eventData.name).trim()) || `${eventData.eventType || 'Event'} in ${eventData.location}`;
                return await createPendingOnboardingConfirmation({
                    flowType: 'organizer_automatch',
                    email: emailRaw,
                    displayName: nameRaw,
                    summaryTitle,
                    payload: { eventData, organizerContact, targetOfferCount, baseUrl },
                    baseUrl
                });
            } catch (pendErr) {
                if (pendErr instanceof functions.https.HttpsError) throw pendErr;
                console.error('Error creating pending confirmation (organizer_automatch):', pendErr);
                throw new functions.https.HttpsError('internal', pendErr.message || 'Fehler beim Senden des Bestätigungslinks.');
            }
        }

        return await executeAutoMatchEventRequestCore({ eventData, organizerContact, targetOfferCount, baseUrl }, { markEmailVerified: true });
    });

async function executeAutoMatchEventRequestCore(data, { markEmailVerified = false } = {}) {
        const { eventData, organizerContact, targetOfferCount, baseUrl } = data || {};
        const emailRaw = organizerContact && organizerContact.email ? String(organizerContact.email).trim().toLowerCase() : '';
        const nameRaw = organizerContact && organizerContact.name ? String(organizerContact.name).trim() : '';
        const phoneRaw = organizerContact && organizerContact.phone ? String(organizerContact.phone).trim() : '';

        const cleanTargetCount = Math.max(1, Math.min(20, Number(targetOfferCount) || DEFAULT_EVENT_MAX_INQUIRIES));
        const cleanBaseUrl = sanitizeBaseUrl(baseUrl);
        const db = admin.firestore();
        const nowDate = new Date();
        const now = nowDate.toISOString();

        try {
            let userRecord = null;
            let isNewAccount = false;

            try {
                userRecord = await admin.auth().getUserByEmail(emailRaw);
                if (markEmailVerified && !userRecord.emailVerified) {
                    await admin.auth().updateUser(userRecord.uid, { emailVerified: true }).catch(() => {});
                }
            } catch (lookupErr) {
                if (lookupErr.code === 'auth/user-not-found') {
                    isNewAccount = true;
                    userRecord = await admin.auth().createUser({
                        email: emailRaw,
                        displayName: nameRaw,
                        emailVerified: Boolean(markEmailVerified)
                    });
                } else {
                    throw lookupErr;
                }
            }

            const uid = userRecord.uid;
            const eventId = `evt_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

            const nameParts = nameRaw.split(/\s+/);
            const firstName = nameParts[0] || nameRaw;
            const lastName = nameParts.slice(1).join(' ');

            const userDocRef = db.collection('users').doc(uid);
            const existingUserDoc = await userDocRef.get();
            if (!existingUserDoc.exists) {
                await userDocRef.set({
                    id: uid,
                    role: 'organizer',
                    email: emailRaw,
                    firstName: firstName,
                    lastName: lastName,
                    contactName: nameRaw,
                    phone: phoneRaw,
                    profileId: eventId,
                    passwordlessOrganizer: true,
                    createdAt: now,
                    updatedAt: now
                });
            } else {
                const uUpdate = { updatedAt: now };
                if (!existingUserDoc.data().profileId) uUpdate.profileId = eventId;
                if (phoneRaw && !existingUserDoc.data().phone) uUpdate.phone = phoneRaw;
                await userDocRef.update(uUpdate);
            }

            const eventTitle = (eventData.name && String(eventData.name).trim()) || `${eventData.eventType || 'Event'} in ${eventData.location}`;
            const datesArr = Array.isArray(eventData.dates) && eventData.dates.length > 0 ? eventData.dates : (eventData.date ? [eventData.date] : []);
            const eventTypesArr = Array.isArray(eventData.eventTypes) && eventData.eventTypes.length > 0 ? eventData.eventTypes : [eventData.eventType || 'Hochzeit'];
            const photosArr = Array.isArray(eventData.photos) ? eventData.photos : [];

            // Keine feste 4-Wochen-Begrenzung: läuft so lange, bis die gewünschte Anzahl an Top-Acts erreicht ist (oder das Event-Datum vorbei ist)
            let expiresDate = null;
            if (datesArr[0]) {
                const parsedEventDate = new Date(datesArr[0]);
                if (!isNaN(parsedEventDate.getTime()) && parsedEventDate > nowDate) {
                    expiresDate = parsedEventDate;
                }
            }
            const nextWaveDate = new Date(nowDate.getTime() + AUTO_DISPATCH_WAVE_INTERVAL_DAYS * 24 * 60 * 60 * 1000);

            const eventRecord = {
                id: eventId,
                creatorId: uid,
                name: eventTitle,
                title: eventTitle,
                type: eventTypesArr[0] || 'Hochzeit',
                eventType: eventTypesArr[0] || 'Hochzeit',
                eventTypes: eventTypesArr,
                location: String(eventData.location).trim(),
                locations: [String(eventData.location).trim()],
                date: datesArr[0] || '',
                dates: datesArr,
                startTime: eventData.startTime || '18:00',
                endTime: eventData.endTime || '22:00',
                budget: Number(eventData.maxBudget || eventData.budget) || 0,
                minBudget: Number(eventData.minBudget || eventData.budget) || 0,
                maxBudget: Number(eventData.maxBudget || eventData.budget) || 0,
                duration: Number(eventData.maxDuration || eventData.duration) || 3,
                minDuration: Number(eventData.minDuration || eventData.duration) || 1,
                maxDuration: Number(eventData.maxDuration || eventData.duration) || 3,
                minPublikum: Number(eventData.minPublikum) || 50,
                maxPublikum: Number(eventData.maxPublikum) || 150,
                genres: Array.isArray(eventData.genres) && eventData.genres.length > 0 ? eventData.genres : ['Pop'],
                musicianTypes: Array.isArray(eventData.musicianTypes) && eventData.musicianTypes.length > 0 ? eventData.musicianTypes : ['Band'],
                instruments: Array.isArray(eventData.instruments) ? eventData.instruments : [],
                technik: Array.isArray(eventData.technik) && eventData.technik.length > 0 ? eventData.technik : ['nach Vereinbarung'],
                description: eventData.description ? String(eventData.description).trim() : '',
                photos: photosArr,
                image: photosArr[0] || '',
                organizerType: eventData.organizerType || 'Privater Veranstalter',
                company: eventData.company ? String(eventData.company).trim() : '',
                inquiryCount: 0,
                maxInquiries: cleanTargetCount,
                source: 'auto_offer_request',
                autoDispatchEnabled: true,
                autoDispatchStatus: 'active',
                autoDispatchTargetOffers: cleanTargetCount,
                autoDispatchWave: 1,
                autoDispatchExpiresAt: expiresDate ? expiresDate.toISOString() : null,
                autoDispatchNextWaveAt: nextWaveDate.toISOString(),
                autoDispatchedTotal: 0,
                baseUrl: cleanBaseUrl,
                isOnline: true,
                createdAt: now,
                updatedAt: now
            };

            await db.collection('events').doc(eventId).set(eventRecord);

            // Welle 1: Sofort automatisch an alle Top-N besten Matches gleichzeitig senden
            const waveRes = await dispatchAutoMatchWaveForEvent(
                db,
                eventId,
                eventRecord,
                cleanTargetCount,
                cleanBaseUrl,
                1
            );

            await db.collection('events').doc(eventId).update({
                autoDispatchedTotal: waveRes.dispatchedCount,
                updatedAt: new Date().toISOString()
            });

            // 1-Klick Magic-Link an den Veranstalter senden (Bestätigung Formular-Eingang + Status-Link)
            const actionCodeSettings = {
                url: `${cleanBaseUrl}/?email=${encodeURIComponent(emailRaw)}&role=organizer#/vermittlungen`,
                handleCodeInApp: true
            };
            const magicLink = await admin.auth().generateSignInWithEmailLink(emailRaw, actionCodeSettings);
            const dispatchedLine = waveRes.dispatchedCount > 0
                ? `Wir haben bereits die <strong>${waveRes.dispatchedCount} bestpassendsten Musiker</strong> für dein Event <strong>„${eventTitle}“</strong> kontaktiert.`
                : `Wir kontaktieren ab sofort die bestpassendsten Musiker für dein Event <strong>„${eventTitle}“</strong>, sobald passende Acts verfügbar sind.`;
            const mailSubject = `Deine Vermittlungsanfrage ist eingegangen 🎵`;
            await sendEmail({
                to: emailRaw,
                subject: mailSubject,
                eventId: eventId,
                html: `
                    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; padding: 20px 12px; background-color: #f8fafc; color: #1e293b;">
                        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width: 560px; margin: 0 auto; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; overflow: hidden;">
                            <tr>
                                <td style="height: 5px; background-color: #2563eb;"></td>
                            </tr>
                            <tr>
                                <td style="padding: 28px 28px 22px;">
                                    <div style="text-align: center; margin-bottom: 16px;">
                                        <img src="https://gigconnact.de/discoball.png" alt="GigConnAct" style="width: 52px; height: 52px; object-fit: contain;">
                                    </div>
                                    <h2 style="margin: 0 0 12px; font-size: 21px; color: #0f172a; text-align: center;">Deine Vermittlungsanfrage ist eingegangen</h2>
                                    <p style="margin: 0 0 12px; font-size: 15px; line-height: 1.6; color: #334155;">Hallo ${nameRaw},</p>
                                    <p style="margin: 0 0 12px; font-size: 15px; line-height: 1.6; color: #334155;">vielen Dank für deine Angaben! Dein Formular für unseren kostenlosen Kontaktvermittlungsservice ist bei uns eingegangen.</p>
                                    <p style="margin: 0 0 14px; font-size: 15px; line-height: 1.6; color: #334155;">${dispatchedLine} Sobald interessierte Musiker zusagen, erhaltet ihr direkt eure Kontaktdaten (bis zu <strong>${cleanTargetCount} Top-Acts</strong>).</p>
                                    <p style="margin: 0 0 22px; font-size: 15px; line-height: 1.6; color: #334155;">Den aktuellen Status deines Kontaktvermittlungsservices kannst du dir jederzeit hier anschauen:</p>
                                    <div style="text-align: center;">
                                        <a href="${magicLink}" style="background-color: #2563eb; color: #ffffff; padding: 13px 26px; text-decoration: none; border-radius: 10px; font-weight: 700; font-size: 15px; display: inline-block;">Status Kontaktvermittlungsservice</a>
                                    </div>
                                </td>
                            </tr>
                            <tr>
                                <td style="padding: 14px 24px 18px; border-top: 1px solid #f1f5f9; text-align: center; font-size: 12px; color: #94a3b8;">
                                    GigConnAct<br>Deine Kontakte für Live-Musik und Events
                                </td>
                            </tr>
                        </table>
                    </div>
                `
            });

            let customToken = null;
            if (isNewAccount) {
                try {
                    customToken = await admin.auth().createCustomToken(uid);
                } catch (ctErr) {
                    console.warn('[executeAutoMatchEventRequestCore] createCustomToken failed (non-fatal):', ctErr.message);
                }
            }

            return {
                success: true,
                eventId: eventId,
                dispatchedCount: waveRes.dispatchedCount,
                targetOfferCount: cleanTargetCount,
                isNewAccount: isNewAccount,
                customToken: customToken
            };
        } catch (error) {
            if (error instanceof functions.https.HttpsError) throw error;
            console.error("Error in createAutoMatchEventRequest:", error);
            throw new functions.https.HttpsError('internal', error.message || 'Fehler beim Starten des Kontaktvermittlungsservices.');
        }
}

// TÄGLICHER CRON-JOB: 7-Tage-Nachrücker & 4-Wochen-Ablauf für Kontaktvermittlungsservice für Veranstalter
exports.startOrganizerAutoDispatchForEvent = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .https.onCall(async (data, context) => {
        if (!context.auth) {
            throw new functions.https.HttpsError('unauthenticated', 'Bitte melde dich an.');
        }
        const uid = context.auth.uid;
        const userEmail = (context.auth.token && context.auth.token.email) ? String(context.auth.token.email).toLowerCase().trim() : '';
        const eventId = data && data.eventId ? String(data.eventId).trim() : '';
        const rawTarget = Number(data && data.targetOffers) || 10;
        const cleanTargetCount = [3, 5, 10].includes(rawTarget) ? rawTarget : Math.min(50, Math.max(1, rawTarget));
        const cleanBaseUrl = sanitizeBaseUrl(data && data.baseUrl);

        if (!eventId) {
            throw new functions.https.HttpsError('invalid-argument', 'eventId fehlt.');
        }

        const db = admin.firestore();
        const evtRef = db.collection('events').doc(eventId);
        const evtSnap = await evtRef.get();
        if (!evtSnap.exists) {
            throw new functions.https.HttpsError('not-found', 'Event nicht gefunden.');
        }
        const evtData = evtSnap.data() || {};
        const isOwner = evtData.creatorId === uid ||
            (userEmail && ((evtData.email || '').toLowerCase().trim() === userEmail || (evtData.clientEmail || '').toLowerCase().trim() === userEmail)) ||
            isAdminEmail(userEmail);
        if (!isOwner) {
            throw new functions.https.HttpsError('permission-denied', 'Keine Berechtigung für dieses Event.');
        }

        const nowDate = new Date();
        const nowIso = nowDate.toISOString();
        const nextWaveDate = new Date(nowDate.getTime() + AUTO_DISPATCH_WAVE_INTERVAL_DAYS * 24 * 60 * 60 * 1000);
        const expiresDate = evtData.date ? new Date(evtData.date) : new Date(nowDate.getTime() + 28 * 24 * 60 * 60 * 1000);
        const validExpiresIso = (expiresDate && !isNaN(expiresDate.getTime()) && expiresDate > nowDate)
            ? expiresDate.toISOString()
            : new Date(nowDate.getTime() + 28 * 24 * 60 * 60 * 1000).toISOString();

        const patch = {
            autoDispatchEnabled: true,
            autoDispatchStatus: 'active',
            autoDispatchTargetOffers: cleanTargetCount,
            maxInquiries: cleanTargetCount,
            autoDispatchWave: (Number(evtData.autoDispatchWave) || 0) + 1,
            autoDispatchStartedAt: evtData.autoDispatchStartedAt || nowIso,
            autoDispatchStoppedAt: null,
            autoDispatchNextWaveAt: nextWaveDate.toISOString(),
            autoDispatchExpiresAt: validExpiresIso,
            baseUrl: cleanBaseUrl,
            updatedAt: nowIso
        };
        await evtRef.set(patch, { merge: true });

        const eventRecord = { id: eventId, ...evtData, ...patch };
        const waveRes = await dispatchAutoMatchWaveForEvent(
            db,
            eventId,
            eventRecord,
            cleanTargetCount,
            cleanBaseUrl,
            1
        );

        await evtRef.set({
            autoDispatchedTotal: (Number(evtData.autoDispatchedTotal) || 0) + (waveRes.dispatchedCount || 0),
            updatedAt: new Date().toISOString()
        }, { merge: true });

        return {
            success: true,
            dispatchedCount: waveRes.dispatchedCount || 0,
            targetOffers: cleanTargetCount
        };
    });

exports.dailyOrganizerAutoDispatchCheck = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .pubsub.schedule('30 8 * * *')
    .timeZone('Europe/Berlin')
    .onRun(async () => {
        const db = admin.firestore();
        const nowDate = new Date();
        const nowIso = nowDate.toISOString();

        const snap = await db.collection('events')
            .where('autoDispatchEnabled', '==', true)
            .get();

        if (snap.empty) {
            console.log('[dailyOrganizerAutoDispatchCheck] Keine aktiven Auto-Dispatch Events.');
            return null;
        }

        let processedWaves = 0;
        let expiredEvents = 0;
        let completedEvents = 0;

        for (const doc of snap.docs) {
            const evt = { id: doc.id, ...doc.data() };
            const expiresAt = evt.autoDispatchExpiresAt ? new Date(evt.autoDispatchExpiresAt) : null;
            const nextWaveAt = evt.autoDispatchNextWaveAt ? new Date(evt.autoDispatchNextWaveAt) : null;

            // 1. Ablauf prüfen (Event-Datum vorbei, 4 Wochen vorbei oder Event nicht mehr aktiv)
            const evtDateObj = evt.date ? new Date(evt.date) : null;
            const todayStart = new Date(nowDate);
            todayStart.setHours(0, 0, 0, 0);
            const isEventDatePassed = Boolean(evtDateObj && !isNaN(evtDateObj.getTime()) && evtDateObj < todayStart);
            if (!isEventActive(evt) || isEventDatePassed || (expiresAt && nowDate >= expiresAt)) {
                await doc.ref.update({
                    autoDispatchEnabled: false,
                    autoDispatchStatus: 'expired',
                    updatedAt: nowIso
                });
                expiredEvents++;
                continue;
            }

            const targetOffers = Number(evt.autoDispatchTargetOffers || evt.maxInquiries) || DEFAULT_EVENT_MAX_INQUIRIES;

            // Zählen, wie viele Kontakte bereits freigeschaltet wurden
            const medsSnap = await db.collection('mediations')
                .where('eventId', '==', evt.id)
                .get();

            let unlockedCount = 0;
            medsSnap.forEach(mDoc => {
                const m = mDoc.data();
                if (m && m.autoDispatched === true && m.status === 'unlocked') {
                    unlockedCount++;
                }
            });

            if (unlockedCount >= targetOffers) {
                await doc.ref.update({
                    autoDispatchEnabled: false,
                    autoDispatchStatus: 'completed',
                    autoDispatchCompletedAt: nowIso,
                    updatedAt: nowIso
                });
                completedEvents++;
                continue;
            }

            // 2. Täglich neue passende Top-Acts (> 70 % Score) anfragen, die noch keine Anfrage erhalten haben
            const missingOffers = targetOffers - unlockedCount;
            const nextWaveNum = (Number(evt.autoDispatchWave) || 1) + 1;
            const cleanBaseUrl = sanitizeBaseUrl(evt.baseUrl);

            const waveRes = await dispatchAutoMatchWaveForEvent(
                db,
                evt.id,
                evt,
                missingOffers,
                cleanBaseUrl,
                nextWaveNum
            );

            const nextDayIso = new Date(nowDate.getTime() + AUTO_DISPATCH_WAVE_INTERVAL_DAYS * 24 * 60 * 60 * 1000).toISOString();
            await doc.ref.update({
                autoDispatchWave: waveRes.dispatchedCount > 0 ? nextWaveNum : (Number(evt.autoDispatchWave) || 1),
                autoDispatchNextWaveAt: nextDayIso,
                autoDispatchedTotal: (Number(evt.autoDispatchedTotal) || 0) + waveRes.dispatchedCount,
                updatedAt: nowIso
            });

            if (waveRes.dispatchedCount > 0) {
                processedWaves++;
            }
        }

        console.log(`[dailyOrganizerAutoDispatchCheck] Fertig. Nachrück-Wellen: ${processedWaves}, Abgeschlossen: ${completedEvents}, Abgelaufen: ${expiredEvents}`);
        return null;
    });

exports.reactivateMusicianAutopilot = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .https.onCall(async (data, context) => {
        if (!context.auth) {
            throw new functions.https.HttpsError('unauthenticated', 'Bitte melde dich an.');
        }
        const uid = context.auth.uid;
        const userEmail = (context.auth.token && context.auth.token.email) ? String(context.auth.token.email).toLowerCase().trim() : '';
        const musicianId = data && data.musicianId ? String(data.musicianId).trim() : '';
        const cleanBaseUrl = sanitizeBaseUrl(data && data.baseUrl);

        if (!musicianId) {
            throw new functions.https.HttpsError('invalid-argument', 'musicianId fehlt.');
        }

        const db = admin.firestore();
        const musRef = db.collection('musicians').doc(musicianId);
        const musSnap = await musRef.get();
        if (!musSnap.exists) {
            throw new functions.https.HttpsError('not-found', 'Musiker-Profil nicht gefunden.');
        }
        const mus = musSnap.data() || {};
        const isOwner = mus.creatorId === uid ||
            (userEmail && String(mus.email || '').toLowerCase().trim() === userEmail) ||
            isAdminEmail(userEmail);
        if (!isOwner) {
            throw new functions.https.HttpsError('permission-denied', 'Keine Berechtigung für dieses Profil.');
        }

        const nowIso = new Date().toISOString();
        const validUntil = mus.autopilotValidUntil ? new Date(mus.autopilotValidUntil) : null;
        if (!validUntil || validUntil <= new Date()) {
            throw new functions.https.HttpsError('failed-precondition', 'Die Laufzeit dieses Pakets ist bereits abgelaufen.');
        }
        const used = Number(mus.autopilotUnlocksUsed) || 0;
        const maxU = Number(mus.autopilotMaxUnlocks) || 3;
        if (used >= maxU) {
            throw new functions.https.HttpsError('failed-precondition', 'Das maximale Kontakt-Kontingent wurde bereits erreicht.');
        }

        await musRef.set({
            autopilotActive: true,
            autopilotStatus: 'active',
            autopilotStoppedByUser: false,
            autopilotStoppedAt: null,
            baseUrl: cleanBaseUrl,
            updatedAt: nowIso
        }, { merge: true });

        const musRecord = { id: musicianId, ...mus, autopilotActive: true, autopilotStatus: 'active', baseUrl: cleanBaseUrl };
        const dispatchRes = await dispatchAutoMatchForMusician(db, musicianId, musRecord, maxU, cleanBaseUrl);

        if (dispatchRes.dispatchedCount > 0) {
            await musRef.set({
                autopilotSentTotal: (Number(mus.autopilotSentTotal) || 0) + dispatchRes.dispatchedCount,
                updatedAt: new Date().toISOString()
            }, { merge: true });
        }

        return {
            success: true,
            dispatchedCount: dispatchRes.dispatchedCount || 0
        };
    });

// ============================================================================
// MUSIKER-KONTAKTVERMITTLUNGSSERVICE (AUTOPILOT S / M / L)
// - S (3 Monate): 17,99 € (bis zu 3 Vermittlungen)
// - M (6 Monate): 29,99 € (bis zu 6 Vermittlungen)
// - L (12 Monate): 49,99 € (bis zu 12 Vermittlungen)
// - Geld-zurück-Garantie, wenn während der Laufzeit nicht mind. 1 Vermittlung entsteht
// - Keine Bevorzugung im Matching (rein nach calculateMatch)
// ============================================================================

async function dispatchAutoMatchForMusician(db, musicianId, musRecord, maxToSend, cleanBaseUrl) {
    const now = new Date().toISOString();

    // 1. Bereits angefragte Events dieses Musikers ermitteln (niemals doppelt anfragen)
    //    UND bereits bestehende offene eingehende Veranstalter-Anfragen (Score > 70 %) sofort automatisch annehmen & freischalten!
    const existingMedsSnap = await db.collection('mediations')
        .where('musicianId', '==', musicianId)
        .get();
    const alreadyContactedEventIds = new Set();
    const openIncomingFromOrganizers = [];
    existingMedsSnap.forEach(doc => {
        const m = { id: doc.id, ...doc.data() };
        if (m && m.eventId) alreadyContactedEventIds.add(m.eventId);
        if (m && m.status === 'requested' && m.initiatedBy === 'organizer' && m.eventId) {
            openIncomingFromOrganizers.push({ ref: doc.ref, data: m });
        }
    });

    // 1b. Bestehende offene eingehende Top-Fit-Anfragen (> 70 %) automatisch annehmen & freischalten
    for (const inc of openIncomingFromOrganizers) {
        try {
            const freshMusIncSnap = await db.collection('musicians').doc(musicianId).get();
            const freshMusInc = freshMusIncSnap.exists ? { id: musicianId, ...freshMusIncSnap.data() } : musRecord;
            if (!hasActiveMusicianAutopilotCredit(freshMusInc)) {
                break;
            }
            const incEvtSnap = await db.collection('events').doc(inc.data.eventId).get();
            if (!incEvtSnap.exists) continue;
            const incEvt = { id: inc.data.eventId, ...incEvtSnap.data() };
            if (!isEventActive(incEvt)) continue;

            const incScore = calculateMatch(freshMusInc, incEvt, 'musician');
            const effectiveScore = Math.max(incScore, Number(inc.data.matchScore) || 0);
            if (effectiveScore <= 70) continue;

            await inc.ref.update({
                status: 'matched',
                matchedAt: now,
                autoDispatchedByMusician: true,
                autoAcceptedByMusician: true,
                matchScore: effectiveScore,
                updatedAt: now
            });

            await unlockMediationAfterPayment(inc.data.id, {
                id: 'autopilot_credit',
                payment_intent: freshMusInc.autopilotPaymentIntentId || null,
                unlockedViaAutopilot: true
            });
            await db.collection('musicians').doc(musicianId).set({
                autopilotUnlocksUsed: admin.firestore.FieldValue.increment(1),
                updatedAt: new Date().toISOString()
            }, { merge: true });
        } catch (incErr) {
            console.warn(`[dispatchAutoMatchForMusician] Auto-accept existing request ${inc.data.id} failed:`, incErr.message);
        }
    }

    // 2. ALLE aktiven Events mit Matching Score > 70 % laden und anfragen
    const eventsSnap = await db.collection('events').get();
    const candidates = [];
    eventsSnap.forEach(doc => {
        const evt = { id: doc.id, ...doc.data() };
        if (!isEventActive(evt)) return;
        if (alreadyContactedEventIds.has(evt.id)) return;

        const evtLimit = Number(evt.maxInquiries) || DEFAULT_EVENT_MAX_INQUIRIES;
        const evtCount = Number(evt.inquiryCount) || 0;
        if (evtCount >= evtLimit) return;

        const score = calculateMatch(musRecord, evt, 'musician');
        if (score > 70) {
            candidates.push({ evt, score, evtLimit });
        }
    });

    candidates.sort((a, b) => b.score - a.score);
    const selected = candidates;
    const dispatchedEventIds = [];
    const musicianName = musRecord.name || musRecord.title || 'Musiker';
    const inboxLink = `${cleanBaseUrl}/#/vermittlungen?tab=requests`;

    for (const item of selected) {
        // Prüfen, ob das Musiker-Kontingent während dieser Schleife bereits voll wurde
        const freshMusLoopSnap = await db.collection('musicians').doc(musicianId).get();
        const freshMusLoop = freshMusLoopSnap.exists ? { id: musicianId, ...freshMusLoopSnap.data() } : musRecord;
        if (!hasActiveMusicianAutopilotCredit(freshMusLoop)) {
            break;
        }

        const { evt, score, evtLimit } = item;
        const mediationId = `med_pair_${musicianId}_${evt.id}`;
        const medRef = db.collection('mediations').doc(mediationId);
        const existingMed = await medRef.get();
        if (existingMed.exists) continue;

        const freshEvtLoopSnap = await db.collection('events').doc(evt.id).get();
        const freshEvtLoop = freshEvtLoopSnap.exists ? { id: evt.id, ...freshEvtLoopSnap.data() } : evt;
        const orgAutoAccepts = await hasActiveOrganizerAutoDispatchCredit(db, evt.id, freshEvtLoop);

        const eventName = evt.name || evt.title || 'Event';
        const eventDate = evt.date || (Array.isArray(evt.dates) && evt.dates[0]) || '';
        const eventLocation = evt.location || (Array.isArray(evt.locations) && evt.locations[0]) || '';

        await medRef.set({
            id: mediationId,
            platformFlow: true,
            eventId: evt.id,
            musicianId: musicianId,
            eventCreatorId: evt.creatorId || null,
            musicianCreatorId: musRecord.creatorId || null,
            initiatedBy: 'musician',
            autoDispatchedByMusician: true,
            ...(orgAutoAccepts ? { autoDispatched: true, autoAcceptedByOrganizer: true } : {}),
            matchScore: score,
            eventName: eventName,
            eventDate: eventDate,
            eventLocation: eventLocation,
            eventBudget: evt.budget || evt.maxBudget || null,
            musicianName: musicianName,
            status: orgAutoAccepts ? 'matched' : 'requested',
            ...(orgAutoAccepts ? { matchedAt: now } : {}),
            paymentStatus: 'unpaid',
            chatId: null,
            unlockedContacts: null,
            baseUrl: cleanBaseUrl,
            createdAt: now,
            updatedAt: now
        });

        await db.collection('events').doc(evt.id).set({
            inquiryCount: admin.firestore.FieldValue.increment(1),
            maxInquiries: evtLimit
        }, { merge: true });

        dispatchedEventIds.push(evt.id);

        if (orgAutoAccepts) {
            try {
                await unlockMediationAfterPayment(mediationId, {
                    id: 'autopilot_credit',
                    payment_intent: freshMusLoop.autopilotPaymentIntentId || null,
                    unlockedViaAutopilot: true
                });
                await db.collection('musicians').doc(musicianId).set({
                    autopilotUnlocksUsed: admin.firestore.FieldValue.increment(1),
                    updatedAt: new Date().toISOString()
                }, { merge: true });
            } catch (autoUnlockErr) {
                console.warn(`Musician autopilot auto-accept unlock failed for ${mediationId}:`, autoUnlockErr.message);
            }
            continue;
        }

        try {
            const orgContact = await resolveOrganizerContactInfo(db, evt, evt.creatorId);
            if (orgContact.email) {
                await sendEmail({
                    to: orgContact.email,
                    eventId: evt.id,
                    musicianId: musicianId,
                    subject: `Neue Vermittlungsanfrage von ${musicianName} für dein Event: ${eventName} 🎵`,
                    html: `
                        <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #fafafa;">
                            <h2 style="color: #2563eb; margin-top: 0;">Neue Vermittlungsanfrage erhalten 🎵</h2>
                            <p>Hallo ${orgContact.name},</p>
                            <p><strong>${musicianName}</strong> (Score: <strong>${score}%</strong>) passt zu deinem Event <strong>„${eventName}“</strong> – du hast eine Vermittlungsanfrage erhalten.</p>
                            <p>Wenn du die Vermittlungsanfrage annimmst, werden die Kontaktdaten für euch direkt freigeschaltet!</p>
                            <p style="text-align: center; margin-top: 24px;">
                                <a href="${inboxLink}" style="background: #2563eb; color: #fff; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">Vermittlungsanfrage ansehen</a>
                            </p>
                        </div>
                    `
                });
            }
        } catch (mailErr) {
            console.warn(`Musician autopilot email failed for event ${evt.id}:`, mailErr.message);
        }
    }

    if (dispatchedEventIds.length > 0) {
        const dispatchedSummary = selected
            .filter(item => dispatchedEventIds.includes(item.evt.id))
            .map(item => `<li><strong>${item.evt.name || item.evt.title || item.evt.id}</strong>${item.evt.location ? ` (${item.evt.location})` : ''} – ${item.score}% Score</li>`)
            .join('');
        await sendEmail({
            to: 'info@gigconnact.de',
            skipMirror: true,
            subject: `[VERMITTLUNGSSERVICE – MUSIKER] ${musicianName} → ${dispatchedEventIds.length} Events`,
            html: `
                <div style="font-family: Arial, sans-serif; padding: 20px; color: #1e293b; max-width: 620px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #ffffff;">
                    <h2 style="color: #7c3aed; margin-top: 0;">Vermittlungsservice für Musiker – Anfragen gesendet 📩</h2>
                    <p><strong>Musiker:</strong> ${musicianName}</p>
                    <p><strong>Angefragte Events (${dispatchedEventIds.length}):</strong></p>
                    <ul>${dispatchedSummary}</ul>
                </div>
            `
        }).catch(() => {});
    }

    return {
        dispatchedCount: dispatchedEventIds.length,
        dispatchedEventIds
    };
}

async function activateMusicianAutopilot(db, musicianId, planId, stripeSessionId, paymentIntentId, targetInquiriesPerWave, cleanBaseUrl) {
    const plan = MUSICIAN_AUTOPILOT_PLANS[planId];
    if (!plan) {
        throw new Error(`Unbekanntes Kontaktvermittlungsservice-Paket: ${planId}`);
    }

    const musRef = db.collection('musicians').doc(musicianId);
    const musDoc = await musRef.get();
    if (!musDoc.exists) {
        throw new Error(`Musiker-Profil nicht gefunden: ${musicianId}`);
    }
    const mus = { id: musDoc.id, ...musDoc.data() };

    // Idempotenz: nicht doppelt aktivieren für dieselbe Stripe-Session
    if (mus.autopilotLastSessionId && mus.autopilotLastSessionId === stripeSessionId) {
        return {
            alreadyActivated: true,
            dispatchedCount: 0,
            validUntil: mus.autopilotValidUntil
        };
    }

    const nowDate = new Date();
    const nowIso = nowDate.toISOString();
    const validUntilDate = new Date(nowDate);
    validUntilDate.setMonth(validUntilDate.getMonth() + plan.months);
    const validUntilIso = validUntilDate.toISOString();
    const cleanTarget = Math.max(4, Math.min(20, Number(targetInquiriesPerWave) || 10));

    await musRef.set({
        autopilotActive: true,
        autopilotPlan: plan.id,
        autopilotPlanName: plan.name,
        autopilotPriceCents: plan.priceCents,
        autopilotStartedAt: nowIso,
        autopilotValidUntil: validUntilIso,
        autopilotMaxUnlocks: plan.maxUnlocks,
        autopilotUnlocksUsed: 0,
        autopilotTargetPerWave: cleanTarget,
        autopilotSentTotal: Number(mus.autopilotSentTotal) || 0,
        autopilotLastSessionId: stripeSessionId,
        autopilotPaymentIntentId: paymentIntentId || null,
        autopilotRefundGuaranteeEligible: true,
        autopilotRefundStatus: 'none',
        autopilotBaseUrl: cleanBaseUrl,
        maxInquiries: Number(mus.maxInquiries) || DEFAULT_MUSICIAN_MAX_INQUIRIES,
        updatedAt: nowIso
    }, { merge: true });

    // Sofort erste Welle an aktuell offene passende Events versenden
    const dispatchRes = await dispatchAutoMatchForMusician(db, musicianId, mus, cleanTarget, cleanBaseUrl);
    if (dispatchRes.dispatchedCount > 0) {
        await musRef.set({
            autopilotSentTotal: admin.firestore.FieldValue.increment(dispatchRes.dispatchedCount),
            autopilotLastWaveAt: new Date().toISOString()
        }, { merge: true });
    }

    const musContact = await resolveMusicianContactInfo(db, mus, mus.creatorId);
    const validUntilFormatted = validUntilDate.toLocaleDateString('de-DE');

    // Finanzen: Vermittlungsservice-Paket (S/M/L) automatisch im Kassenbuch erfassen
    if (plan && plan.priceCents > 0) {
        try {
            await recordStripeIncomeAndFee(db, {
                paymentIntentId: paymentIntentId || null,
                sessionId: stripeSessionId || null,
                amountCents: plan.priceCents,
                category: 'vermittlungsservice',
                description: `${plan.name} – ${musContact.actName || 'Musiker'}`,
                dateIso: nowIso,
                relatedId: musicianId
            });
        } catch (finErr) {
            console.warn('[activateMusicianAutopilot] Finance tracking failed (non-fatal):', finErr.message);
        }
    }

    const dispatchSummaryText = dispatchRes.dispatchedCount > 0
        ? `Wir haben dein Profil soeben an <strong>${dispatchRes.dispatchedCount === 1 ? '1 passendes Event' : `${dispatchRes.dispatchedCount} passende Events`}</strong> gesendet und suchen ab sofort täglich nach neuen passenden Veranstaltungen für dich!`
        : `Wir suchen ab sofort täglich nach passenden Events für dich und senden dein Profil an die besten Treffer!`;

    const planLetter = planId === '12m' ? 'L' : (planId === '6m' ? 'M' : 'S');
    const minGuaranteeCount = Number(plan.minGuaranteeUnlocks) || 1;
    const guaranteeConditionText = minGuaranteeCount === 1
        ? 'Sollte während der gesamten Laufzeit nicht mindestens 1 Kontaktvermittlung entstehen'
        : `Sollten während der gesamten Laufzeit nicht mindestens ${minGuaranteeCount} Kontaktvermittlungen entstehen`;

    if (musContact.email) {
        await sendEmail({
            to: musContact.email,
            subject: `Dein Vermittlungsservice Paket ${planLetter} ist jetzt aktiv! 🚀`,
            html: `
                <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #fafafa;">
                    <h2 style="color: #7c3aed; margin-top: 0;">Vermittlungsservice erfolgreich aktiviert! 🚀</h2>
                    <p>Hallo ${musContact.name},</p>
                    <p>vielen Dank für deine Buchung des <strong>Vermittlungsservice Paket ${planLetter}</strong> für <strong>${plan.months} Monate</strong> (${plan.priceDisplay}).</p>
                    <ul style="line-height: 1.65; padding-left: 1.2rem;">
                        <li><strong>Laufzeit:</strong> bis zum ${validUntilFormatted}</li>
                        <li><strong>Kontaktvermittlungen:</strong> bis zu ${plan.maxUnlocks} Kontaktfreischaltungen im Paket enthalten</li>
                        <li><strong>Sofort-Start:</strong> ${dispatchSummaryText}</li>
                        <li><strong>Geld-zurück-Garantie:</strong> ${guaranteeConditionText}, erhältst du dein Geld zurück.</li>
                    </ul>
                    <p style="text-align: center; margin-top: 24px;">
                        <a href="${cleanBaseUrl}/#/vermittlungen" style="background: #7c3aed; color: #fff; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">Zu meinen Kontaktvermittlungen</a>
                    </p>
                </div>
            `
        });
    }

    await sendEmail({
        to: 'info@gigconnact.de',
        subject: `[AUTOPILOT GEBUCHT ${plan.priceDisplay}] ${musContact.actName} – ${plan.shortLabel}`,
        html: `
            <p>Ein Musiker hat den Kontaktvermittlungsservice über Stripe gebucht:</p>
            <p><strong>Musiker:</strong> ${musContact.actName} (${musContact.email})</p>
            <p><strong>Paket:</strong> ${plan.name} (${plan.priceDisplay})</p>
            <p><strong>Laufzeit bis:</strong> ${validUntilFormatted}</p>
            <p><strong>Sofort versendete Anfragen:</strong> ${dispatchRes.dispatchedCount}</p>
        `
    });

    return {
        alreadyActivated: false,
        dispatchedCount: dispatchRes.dispatchedCount,
        validUntil: validUntilIso
    };
}

exports.createMusicianAutopilotCheckoutSession = functions
    .region('europe-west3')
    .runWith({ secrets: ['STRIPE_SECRET_KEY'] })
    .https.onCall(async (data, context) => {
        if (!context.auth) {
            throw new functions.https.HttpsError('unauthenticated', 'Bitte melde dich als Musiker an.');
        }

        const { musicianId, planId, targetInquiriesPerWave, baseUrl } = data || {};
        const plan = MUSICIAN_AUTOPILOT_PLANS[planId];
        if (!musicianId || !plan) {
            throw new functions.https.HttpsError('invalid-argument', 'Ungültiges Paket oder fehlendes Musiker-Profil.');
        }

        const stripeKey = (process.env.STRIPE_SECRET_KEY || '').trim();
        if (!stripeKey) {
            throw new functions.https.HttpsError('failed-precondition', 'Stripe ist serverseitig nicht konfiguriert.');
        }

        const uid = context.auth.uid;
        const userEmail = (context.auth.token && context.auth.token.email) || '';
        const isAdmin = isAdminEmail(userEmail);
        const cleanBaseUrl = sanitizeBaseUrl(baseUrl);
        const cleanTarget = Math.max(4, Math.min(20, Number(targetInquiriesPerWave) || 10));

        try {
            const db = admin.firestore();
            const musDoc = await db.collection('musicians').doc(musicianId).get();
            if (!musDoc.exists) {
                throw new functions.https.HttpsError('not-found', 'Musiker-Profil wurde nicht gefunden.');
            }
            const mus = musDoc.data();
            const isMusicianOwner = mus.creatorId === uid || (userEmail && mus.email === userEmail);
            if (!isMusicianOwner && !isAdmin) {
                throw new functions.https.HttpsError('permission-denied', 'Du kannst den Kontaktvermittlungsservice nur für dein eigenes Musiker-Profil buchen.');
            }

            const Stripe = require('stripe');
            const stripe = Stripe(stripeKey);

            const session = await stripe.checkout.sessions.create({
                mode: 'payment',
                locale: 'de',
                customer_email: userEmail || undefined,
                payment_intent_data: {
                    description: `GigConnAct ${plan.name} (Einmalzahlung)`,
                    statement_descriptor_suffix: 'SERVICE'
                },
                line_items: [
                    {
                        price_data: {
                            currency: 'eur',
                            unit_amount: plan.priceCents,
                            product_data: {
                                name: `GigConnAct ${plan.name}`,
                                description: `Kontaktvermittlung für ${plan.months} Monate (bis zu ${plan.maxUnlocks} kostenlose Kontaktfreischaltungen inkl. Geld-zurück-Garantie bei weniger als ${plan.minGuaranteeUnlocks || 1} ${(plan.minGuaranteeUnlocks || 1) === 1 ? 'Kontaktvermittlung' : 'Kontaktvermittlungen'}).`
                            }
                        },
                        quantity: 1
                    }
                ],
                metadata: {
                    type: 'musician_autopilot',
                    planId: plan.id,
                    musicianId: musicianId,
                    musicianCreatorId: mus.creatorId || uid,
                    targetInquiriesPerWave: String(cleanTarget),
                    baseUrl: cleanBaseUrl
                },
                success_url: `${cleanBaseUrl}/#/vermittlungen?autopilot=success&musicianId=${encodeURIComponent(musicianId)}&planId=${encodeURIComponent(plan.id)}&session_id={CHECKOUT_SESSION_ID}`,
                cancel_url: `${cleanBaseUrl}/#/vermittlungen?autopilot=cancelled`
            });

            return { url: session.url, sessionId: session.id };
        } catch (error) {
            if (error instanceof functions.https.HttpsError) throw error;
            console.error('Error in createMusicianAutopilotCheckoutSession:', error);
            throw new functions.https.HttpsError('internal', error.message || 'Fehler beim Starten des Stripe-Checkouts.');
        }
    });

exports.verifyMusicianAutopilotCheckoutSession = functions
    .region('europe-west3')
    .runWith({ secrets: ['STRIPE_SECRET_KEY', 'RESEND_API_KEY'] })
    .https.onCall(async (data, context) => {
        const { sessionId, baseUrl } = data || {};
        if (!sessionId) {
            throw new functions.https.HttpsError('invalid-argument', 'Fehlende sessionId.');
        }

        const stripeKey = (process.env.STRIPE_SECRET_KEY || '').trim();
        if (!stripeKey) {
            throw new functions.https.HttpsError('failed-precondition', 'Stripe ist serverseitig nicht konfiguriert.');
        }

        try {
            const Stripe = require('stripe');
            const stripe = Stripe(stripeKey);
            const session = await stripe.checkout.sessions.retrieve(sessionId);

            if (!session || session.payment_status !== 'paid') {
                return { success: false, paid: false };
            }
            if (!session.metadata || session.metadata.type !== 'musician_autopilot') {
                throw new functions.https.HttpsError('invalid-argument', 'Ungültige Checkout-Session.');
            }

            const result = await activateMusicianAutopilot(
                admin.firestore(),
                session.metadata.musicianId,
                session.metadata.planId,
                session.id,
                session.payment_intent || null,
                Number(session.metadata.targetInquiriesPerWave) || 10,
                sanitizeBaseUrl(baseUrl || session.metadata.baseUrl)
            );

            return {
                success: true,
                paid: true,
                dispatchedCount: result.dispatchedCount,
                validUntil: result.validUntil,
                alreadyActivated: result.alreadyActivated
            };
        } catch (error) {
            if (error instanceof functions.https.HttpsError) throw error;
            console.error('Error in verifyMusicianAutopilotCheckoutSession:', error);
            throw new functions.https.HttpsError('internal', error.message || 'Fehler beim Prüfen des Kontaktvermittlungsservice-Pakets.');
        }
    });

// TÄGLICHER CRON-JOB: Kontaktvermittlungsservice für Musiker (automatischer Versand + Geld-zurück-Garantie bei Ablauf)
exports.dailyMusicianAutopilotCheck = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY', 'STRIPE_SECRET_KEY'] })
    .pubsub.schedule('45 8 * * *')
    .timeZone('Europe/Berlin')
    .onRun(async () => {
        const db = admin.firestore();
        const nowDate = new Date();
        const nowIso = nowDate.toISOString();

        const snap = await db.collection('musicians')
            .where('autopilotActive', '==', true)
            .get();

        if (snap.empty) {
            console.log('[dailyMusicianAutopilotCheck] Keine aktiven Autopilot-Musiker.');
            return null;
        }

        const stripeKey = process.env.STRIPE_SECRET_KEY || null;
        const stripe = stripeKey ? require('stripe')(stripeKey) : null;

        let totalDispatched = 0;
        let expiredCount = 0;
        let refundedCount = 0;

        for (const doc of snap.docs) {
            const mus = { id: doc.id, ...doc.data() };
            const validUntil = mus.autopilotValidUntil ? new Date(mus.autopilotValidUntil) : null;
            const unlocksUsed = Number(mus.autopilotUnlocksUsed) || 0;
            const maxUnlocks = Number(mus.autopilotMaxUnlocks) || 3;

            // 1. Laufzeit abgelaufen ODER Kontingent voll ausgeschöpft -> Paket beenden & Abschluss-Mail + Admin-Info senden
            const isExpired = Boolean(validUntil && nowDate >= validUntil);
            const isQuotaFull = unlocksUsed >= maxUnlocks;

            if (isExpired || isQuotaFull) {
                expiredCount++;
                let refundStatus = mus.autopilotRefundStatus || 'none';
                const plan = MUSICIAN_AUTOPILOT_PLANS[mus.autopilotPlan] || MUSICIAN_AUTOPILOT_PLANS['3m'];
                const planName = mus.autopilotPlanName || plan.name;
                const planMonths = plan.months || 3;

                const updatePayload = {
                    autopilotActive: false,
                    autopilotStatus: isQuotaFull ? 'completed' : 'expired',
                    autopilotEndedReason: isQuotaFull ? 'quota_reached' : 'expired',
                    autopilotEndedAt: nowIso,
                    updatedAt: nowIso
                };

                // Alle noch offenen Autopilot-Anfragen dieses Musikers schließen, damit kein Veranstalter mehr Kontaktdaten freischalten kann
                try {
                    const openAutoMedsSnap = await db.collection('mediations')
                        .where('musicianId', '==', mus.id)
                        .get();
                    for (const medDoc of openAutoMedsSnap.docs) {
                        const md = medDoc.data() || {};
                        if (md.autoDispatchedByMusician === true && (md.status === 'requested' || md.status === 'matched')) {
                            await medDoc.ref.update({
                                status: 'closed_quota_reached',
                                previousStatus: md.status || 'requested',
                                closedReason: isQuotaFull ? 'musician_quota_reached' : 'musician_autopilot_expired',
                                closedAt: nowIso,
                                updatedAt: nowIso
                            }).catch(() => {});
                        }
                    }
                } catch (closeErr) {
                    console.warn('[dailyMusicianAutopilotCheck] Closing open mediations warning:', closeErr.message);
                }

                const alreadyNotifiedForCycle = Boolean(
                    mus.autopilotEndNoticeSentAt &&
                    (!mus.autopilotStartedAt || mus.autopilotEndNoticeSentAt >= mus.autopilotStartedAt)
                );

                if (!alreadyNotifiedForCycle) {
                    const musContact = await resolveMusicianContactInfo(db, mus, mus.creatorId);
                    const crypto = require('crypto');
                    const guaranteeToken = crypto.randomBytes(24).toString('hex');
                    const fnBase = 'https://europe-west3-gigconnact.cloudfunctions.net/handleAutopilotGuaranteeChoiceHttp';
                    const extendUrl = `${fnBase}?musicianId=${encodeURIComponent(mus.id)}&token=${guaranteeToken}&choice=extend_same`;
                    const refundUrl = `${fnBase}?musicianId=${encodeURIComponent(mus.id)}&token=${guaranteeToken}&choice=refund`;
                    const bookNewUrl = `${fnBase}?musicianId=${encodeURIComponent(mus.id)}&token=${guaranteeToken}&choice=book_new`;

                    const minGuaranteeUnlocks = Number(plan.minGuaranteeUnlocks) || (mus.autopilotPlan === '12m' ? 3 : (mus.autopilotPlan === '6m' ? 2 : 1));
                    const guaranteeEligible = (
                        unlocksUsed < minGuaranteeUnlocks &&
                        mus.autopilotRefundGuaranteeEligible !== false &&
                        mus.autopilotStoppedByUser !== true &&
                        refundStatus !== 'refunded'
                    );

                    if (guaranteeEligible) {
                        refundStatus = 'choice_sent';
                        updatePayload.autopilotGuaranteeSentAt = nowIso;
                        refundedCount++;
                    }

                    updatePayload.autopilotGuaranteeToken = guaranteeToken;
                    updatePayload.autopilotEndNoticeSentAt = nowIso;

                    const endReasonText = isQuotaFull
                        ? `alle <strong>${unlocksUsed} von ${maxUnlocks}</strong> enthaltenen Kontaktvermittlungen deines Pakets <strong>${planName}</strong> erfolgreich bereitgestellt wurden`
                        : `die Laufzeit deines Pakets <strong>${planName}</strong> heute abgelaufen ist`;

                    const vermittlungsSummaryHtml = guaranteeEligible
                        ? `<div style="background: #fef2f2; border: 1px solid #fecaca; border-radius: 10px; padding: 12px 14px; margin: 14px 0; color: #991b1b; font-size: 0.92rem;"><strong>Ergebnis:</strong> Es wurden <strong>${unlocksUsed} ${unlocksUsed === 1 ? 'Kontaktvermittlung' : 'Kontaktvermittlungen'}</strong> bereitgestellt – damit wurde das Garantie-Ziel von mindestens <strong>${minGuaranteeUnlocks} ${minGuaranteeUnlocks === 1 ? 'Kontaktvermittlung' : 'Kontaktvermittlungen'}</strong> leider nicht erreicht.</div>`
                        : `<div style="background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 10px; padding: 12px 14px; margin: 14px 0; color: #166534; font-size: 0.92rem;"><strong>Ergebnis:</strong> Es wurden insgesamt <strong>${unlocksUsed} ${unlocksUsed === 1 ? 'Kontaktvermittlung' : 'Kontaktvermittlungen'}</strong> (von ${maxUnlocks} möglichen) für dich bereitgestellt.</div>`;

                    const buttonsHtml = guaranteeEligible ? `
                        <p>Deine <strong>100 % Geld-zurück-Garantie</strong> greift – wähle einfach mit einem Klick, wie es weitergehen soll:</p>
                        <div style="margin: 22px 0; text-align: center;">
                            <a href="${extendUrl}" style="background: linear-gradient(135deg, #16a34a 0%, #15803d 100%); color: #ffffff; padding: 13px 22px; text-decoration: none; border-radius: 10px; font-weight: 800; display: inline-block; margin-bottom: 10px;">
                                ✨ Gleiches Paket kostenlos verlängern (${planMonths} Monate)
                            </a>
                            <br>
                            <a href="${refundUrl}" style="background: #f1f5f9; color: #334155; border: 1.5px solid #cbd5e1; padding: 11px 20px; text-decoration: none; border-radius: 10px; font-weight: 700; display: inline-block; margin-bottom: 10px;">
                                💶 100 % Geld zurückerstatten
                            </a>
                            <br>
                            <a href="${bookNewUrl}" style="background: linear-gradient(135deg, #7c3aed 0%, #6d28d9 100%); color: #ffffff; padding: 11px 20px; text-decoration: none; border-radius: 10px; font-weight: 700; display: inline-block;">
                                🚀 Neues Paket buchen
                            </a>
                        </div>
                    ` : `
                        <p>Möchtest du weiterhin passende Gigs vorgeschlagen bekommen?</p>
                        <div style="margin: 22px 0; text-align: center;">
                            <a href="${bookNewUrl}" style="background: linear-gradient(135deg, #7c3aed 0%, #6d28d9 100%); color: #ffffff; padding: 13px 22px; text-decoration: none; border-radius: 10px; font-weight: 800; display: inline-block;">
                                🚀 Neues Paket buchen
                            </a>
                        </div>
                    `;

                    if (musContact.email) {
                        await sendEmail({
                            to: musContact.email,
                            subject: guaranteeEligible
                                ? `Dein Kontaktvermittlungsservice ist beendet – jetzt Option wählen`
                                : `Dein Kontaktvermittlungsservice ist beendet (${unlocksUsed} ${unlocksUsed === 1 ? 'Kontaktvermittlung' : 'Kontaktvermittlungen'})`,
                            html: `
                                <div style="font-family: Arial, sans-serif; padding: 22px; color: #1e293b; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 14px; background: #ffffff;">
                                    <h2 style="color: #7c3aed; margin-top: 0;">Dein Kontaktvermittlungsservice ist beendet</h2>
                                    <p>Hallo ${musContact.name},</p>
                                    <p>dein GigConnAct Kontaktvermittlungsservice wurde beendet, weil ${endReasonText}.</p>
                                    ${vermittlungsSummaryHtml}
                                    ${buttonsHtml}
                                    <p style="font-size: 0.85rem; color: #64748b; margin-bottom: 0;">Dein Musiker-Profil bleibt selbstverständlich weiterhin kostenlos auf GigConnAct aktiv.<br><br>Liebe Grüße,<br>Dein GigConnAct-Team</p>
                                </div>
                            `
                        });
                    }

                    await sendEmail({
                        to: 'info@gigconnact.de',
                        skipMirror: true,
                        subject: `[KONTAKTVERMITTLUNGSSERVICE BEENDET – ${unlocksUsed}/${maxUnlocks} KONTAKTVERMITTLUNGEN] ${musContact.actName}`,
                        html: `
                            <div style="font-family: Arial, sans-serif; padding: 18px; color: #1e293b;">
                                <h3 style="color: #7c3aed; margin-top: 0;">Kontaktvermittlungsservice für Musiker beendet</h3>
                                <p><strong>Musiker / Act:</strong> ${musContact.actName} (${musContact.email || 'keine E-Mail'})</p>
                                <p><strong>Paket:</strong> ${planName}</p>
                                <p><strong>Grund:</strong> ${isQuotaFull ? 'Kontingent vollständig ausgeschöpft' : 'Laufzeit abgelaufen'}</p>
                                <p><strong>Bereitgestellte Kontaktvermittlungen:</strong> ${unlocksUsed} von ${maxUnlocks}</p>
                                <p><strong>Musiker-ID:</strong> ${mus.id}</p>
                                <p><strong>PaymentIntent:</strong> ${mus.autopilotPaymentIntentId || '—'}</p>
                                <p><strong>Versendete Kunden-Mail:</strong> ${guaranteeEligible ? 'Auswahl-Mail mit 3 Optionen (Gleiches Paket kostenlos verlängern / Geld zurück / Neues Paket buchen)' : 'Abschluss-Mail mit Vermittlungsanzahl & Button „Neues Paket buchen“'}. Sobald der Kunde einen Button klickt, erhältst du sofort eine weitere E-Mail.</p>
                            </div>
                        `
                    });
                }

                updatePayload.autopilotRefundStatus = refundStatus;
                await doc.ref.update(updatePayload);
                continue;
            }

            // 2. Noch aktiv & noch freie Vermittlungen im Kontingent -> neue passende Events anfragen
            if (!isMusicianActive(mus)) {
                continue;
            }

            const cleanBaseUrl = sanitizeBaseUrl(mus.autopilotBaseUrl);
            const perRunLimit = Math.min(5, Number(mus.autopilotTargetPerWave) || 5);
            const res = await dispatchAutoMatchForMusician(db, mus.id, mus, perRunLimit, cleanBaseUrl);
            if (res.dispatchedCount > 0) {
                totalDispatched += res.dispatchedCount;
                await doc.ref.set({
                    autopilotSentTotal: admin.firestore.FieldValue.increment(res.dispatchedCount),
                    autopilotLastWaveAt: nowIso,
                    updatedAt: nowIso
                }, { merge: true });
            }
        }

        console.log(`[dailyMusicianAutopilotCheck] Fertig. Neue Anfragen: ${totalDispatched}, Abgelaufen: ${expiredCount}, Garantie-Auswahl gesendet: ${refundedCount}`);
        return null;
    });

// 1-KLICK AUTOMATISIERUNG FÜR GELD-ZURÜCK-GARANTIE: 3 MONATE KOSTENLOS VERLÄNGERN ODER AUTOMATISCHE ERSTATTUNG
exports.handleAutopilotGuaranteeChoiceHttp = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY', 'STRIPE_SECRET_KEY'] })
    .https.onRequest(async (req, res) => {
        const musicianId = String(req.query.musicianId || '').trim();
        const token = String(req.query.token || '').trim();
        const choice = String(req.query.choice || '').trim();

        const renderPage = (title, bodyHtml, accent = '#7c3aed') => {
            res.set('Content-Type', 'text/html; charset=utf-8');
            res.status(200).send(`<!DOCTYPE html>
<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} – GigConnAct</title>
<style>body{margin:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f8fafc;color:#0f172a;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:1.25rem;box-sizing:border-box;}
.card{max-width:480px;width:100%;background:#fff;border:1px solid #e2e8f0;border-radius:18px;padding:2rem;text-align:center;box-shadow:0 16px 35px rgba(15,23,42,0.08);}
h1{font-size:1.35rem;margin:0 0 0.75rem;color:${accent};}p{font-size:0.95rem;line-height:1.55;color:#475569;margin:0 0 1rem;}
a.btn{display:inline-block;margin-top:0.5rem;padding:0.8rem 1.4rem;border-radius:10px;background:linear-gradient(135deg,#7c3aed 0%,#2563eb 100%);color:#fff;text-decoration:none;font-weight:800;font-size:0.92rem;}</style>
</head><body><div class="card"><h1>${title}</h1>${bodyHtml}<a class="btn" href="https://www.gigconnact.de/#/profile">Zu meinem Profil</a></div></body></html>`);
        };

        if (!musicianId || !token || !['extend_same', 'extend3m', 'refund', 'book_new'].includes(choice)) {
            return renderPage('Ungültiger Link', '<p>Dieser Link ist leider unvollständig oder ungültig. Bei Fragen melde dich gerne an info@gigconnact.de.</p>', '#dc2626');
        }

        try {
            const db = admin.firestore();
            const docRef = db.collection('musicians').doc(musicianId);
            const snap = await docRef.get();
            if (!snap.exists) {
                return renderPage('Profil nicht gefunden', '<p>Das zugehörige Musiker-Profil wurde nicht gefunden.</p>', '#dc2626');
            }

            const mus = { id: snap.id, ...snap.data() };
            if (!mus.autopilotGuaranteeToken || mus.autopilotGuaranteeToken !== token) {
                return renderPage('Link bereits verwendet', '<p>Diese Auswahl wurde bereits bearbeitet oder der Link ist abgelaufen. Schau gerne in dein Profil oder schreib uns an info@gigconnact.de.</p>', '#64748b');
            }

            const nowDate = new Date();
            const nowIso = nowDate.toISOString();
            const musContact = await resolveMusicianContactInfo(db, mus, mus.creatorId);
            const plan = MUSICIAN_AUTOPILOT_PLANS[mus.autopilotPlan] || MUSICIAN_AUTOPILOT_PLANS['3m'];
            const planName = mus.autopilotPlanName || plan.name;
            const planMonths = choice === 'extend3m' ? 3 : (plan.months || 3);
            const unlocksUsed = Number(mus.autopilotUnlocksUsed) || 0;
            const maxUnlocks = Number(mus.autopilotMaxUnlocks) || plan.maxUnlocks || 3;

            if (choice === 'book_new') {
                await sendEmail({
                    to: 'info@gigconnact.de',
                    skipMirror: true,
                    subject: `[KONTAKTVERMITTLUNGSSERVICE: NEUES PAKET GEKLICKT] ${musContact.actName}`,
                    html: `
                        <div style="font-family: Arial, sans-serif; padding: 18px; color: #1e293b;">
                            <h3 style="color: #7c3aed; margin-top: 0;">Kunde hat „Neues Paket buchen“ geklickt</h3>
                            <p><strong>Musiker / Act:</strong> ${musContact.actName} (${musContact.email || '—'})</p>
                            <p><strong>Bisheriges Paket:</strong> ${planName}</p>
                            <p><strong>Bereitgestellte Kontaktvermittlungen:</strong> ${unlocksUsed} von ${maxUnlocks}</p>
                            <p><strong>Musiker-ID:</strong> ${mus.id}</p>
                            <p>Der Kunde wurde automatisch in sein Profil zur Buchung eines neuen Pakets weitergeleitet.</p>
                        </div>
                    `
                });
                return res.redirect(302, 'https://www.gigconnact.de/#/profile');
            }

            const minGuaranteeUnlocks = Number(plan.minGuaranteeUnlocks) || (mus.autopilotPlan === '12m' ? 3 : (mus.autopilotPlan === '6m' ? 2 : 1));
            if (unlocksUsed >= minGuaranteeUnlocks || mus.autopilotRefundGuaranteeEligible === false) {
                return renderPage('Nicht verfügbar', '<p>Für dieses Paket wurde das Garantie-Ziel bereits erreicht oder die Garantie ist nicht anwendbar. Du kannst jederzeit in deinem Profil ein neues Paket buchen.</p>', '#64748b');
            }

            if (choice === 'extend_same' || choice === 'extend3m') {
                const newValidUntil = new Date(nowDate);
                newValidUntil.setMonth(newValidUntil.getMonth() + planMonths);
                const newValidStr = newValidUntil.toLocaleDateString('de-DE');

                await docRef.update({
                    autopilotActive: true,
                    autopilotValidUntil: newValidUntil.toISOString(),
                    autopilotStartedAt: nowIso,
                    autopilotMaxUnlocks: plan.maxUnlocks || maxUnlocks,
                    autopilotUnlocksUsed: 0,
                    autopilotRefundStatus: 'extended_same',
                    autopilotExtendedFreeMonths: planMonths,
                    autopilotGuaranteeToken: admin.firestore.FieldValue.delete(),
                    autopilotEndNoticeSentAt: admin.firestore.FieldValue.delete(),
                    autopilotGuaranteeChosenAt: nowIso,
                    updatedAt: nowIso
                });

                if (musContact.email) {
                    await sendEmail({
                        to: musContact.email,
                        subject: `Dein Paket (${planMonths} Monate) wurde kostenlos verlängert 🎉`,
                        html: `
                            <div style="font-family: Arial, sans-serif; padding: 20px; color: #1e293b; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px;">
                                <h2 style="color: #16a34a; margin-top: 0;">${planMonths} Monate kostenlos verlängert! 🎉</h2>
                                <p>Hallo ${musContact.name},</p>
                                <p>wie gewünscht haben wir dein Paket <strong>${planName}</strong> ab sofort kostenlos um weitere <strong>${planMonths} Monate</strong> bis zum <strong>${newValidStr}</strong> verlängert.</p>
                                <p>Wir senden dein Profil weiterhin an passende Veranstalter – viel Erfolg bei deinen kommenden Gigs!</p>
                            </div>
                        `
                    });
                }

                await sendEmail({
                    to: 'info@gigconnact.de',
                    skipMirror: true,
                    subject: `[GARANTIE: KOSTENLOSE VERLÄNGERUNG (${planMonths} MONATE)] ${musContact.actName}`,
                    html: `<p><strong>${musContact.actName}</strong> (${musContact.email || '—'}) hat soeben die <strong>kostenlose Verlängerung seines Pakets (${planName} – ${planMonths} Monate</strong>, bis ${newValidStr}) gewählt. Das Paket wurde automatisch wieder aktiviert.</p>`
                });

                return renderPage(
                    `${planMonths} Monate kostenlos verlängert! 🎉`,
                    `<p>Dein Paket <strong>${planName}</strong> ist ab sofort wieder aktiv und läuft kostenlos bis zum <strong>${newValidStr}</strong> weiter.</p><p>Wir halten weiter Ausschau nach passenden Gigs für dich.</p>`,
                    '#16a34a'
                );
            }

            // choice === 'refund'
            const stripeKey = process.env.STRIPE_SECRET_KEY || null;
            const stripe = stripeKey ? require('stripe')(stripeKey) : null;
            let autoRefundSucceeded = false;
            let refundStatus = 'manual_review_required';

            if (stripe && mus.autopilotPaymentIntentId) {
                try {
                    const createdRefund = await stripe.refunds.create({
                        payment_intent: mus.autopilotPaymentIntentId,
                        reason: 'requested_by_customer'
                    });
                    autoRefundSucceeded = true;
                    refundStatus = 'refunded';
                    try {
                        await recordStripeRefundTransaction(db, {
                            refundId: createdRefund.id,
                            paymentIntentId: mus.autopilotPaymentIntentId,
                            amountCents: createdRefund.amount || Number(mus.autopilotPriceCents) || plan.priceCents || 0,
                            description: `Geld-zurück-Garantie (${planName}) – ${musContact.actName || 'Musiker'}`,
                            dateIso: nowIso,
                            relatedId: mus.id
                        });
                    } catch (finErr) {
                        console.warn('[handleAutopilotGuaranteeChoiceHttp] Finance refund tracking failed (non-fatal):', finErr.message);
                    }
                } catch (refundErr) {
                    console.warn(`[handleAutopilotGuaranteeChoiceHttp] Auto-Refund failed for ${mus.id}:`, refundErr.message);
                    refundStatus = 'manual_review_required';
                }
            }

            await docRef.update({
                autopilotActive: false,
                autopilotRefundStatus: refundStatus,
                autopilotGuaranteeToken: admin.firestore.FieldValue.delete(),
                autopilotGuaranteeChosenAt: nowIso,
                updatedAt: nowIso
            });

            if (musContact.email) {
                await sendEmail({
                    to: musContact.email,
                    subject: autoRefundSucceeded
                        ? `Deine GigConnAct Rückerstattung wurde veranlasst`
                        : `Deine Rückerstattungsanfrage ist eingegangen`,
                    html: `
                        <div style="font-family: Arial, sans-serif; padding: 20px; color: #1e293b; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px;">
                            <h2 style="color: #7c3aed; margin-top: 0;">Geld-zurück-Garantie</h2>
                            <p>Hallo ${musContact.name},</p>
                            <p>${autoRefundSucceeded
                                ? 'wir haben dir den vollen Paketpreis soeben über deine ursprüngliche Zahlungsmethode zurückerstattet.'
                                : 'deine Rückerstattungsanfrage ist bei uns eingegangen. Unser Team erstattet dir den vollen Betrag kurzfristig manuell zurück.'}</p>
                            <p>Dein Musiker-Profil bleibt weiterhin kostenlos auf GigConnAct aktiv.</p>
                        </div>
                    `
                });
            }

            await sendEmail({
                to: 'info@gigconnact.de',
                skipMirror: true,
                subject: `[GARANTIE: ${autoRefundSucceeded ? 'ERSTATTET' : 'MANUELL ERSTATTEN'}] ${musContact.actName}`,
                html: `
                    <p><strong>${musContact.actName}</strong> (${musContact.email || '—'}) hat die <strong>Geld-zurück-Garantie</strong> gewählt.</p>
                    <p><strong>Status:</strong> ${autoRefundSucceeded ? 'Automatisch über Stripe erstattet' : 'Manuelle Rückerstattung erforderlich'}</p>
                    <p><strong>Paket:</strong> ${planName}</p>
                    <p><strong>PaymentIntent:</strong> ${mus.autopilotPaymentIntentId || '—'}</p>
                `
            });

            return renderPage(
                autoRefundSucceeded ? 'Rückerstattung veranlasst ✅' : 'Rückerstattung angefordert ✅',
                autoRefundSucceeded
                    ? '<p>Wie versprochen wurde dir der volle Paketpreis soeben über deine ursprüngliche Zahlungsmethode zurückerstattet.</p><p>Dein Musiker-Profil bleibt weiterhin kostenlos auf GigConnAct aktiv.</p>'
                    : '<p>Deine Rückerstattung wurde vorgemerkt und wird von unserem Team kurzfristig veranlasst. Du erhältst eine Bestätigung per E-Mail.</p>',
                '#7c3aed'
            );
        } catch (err) {
            console.error('handleAutopilotGuaranteeChoiceHttp error:', err);
            return renderPage('Fehler', '<p>Es ist ein technischer Fehler aufgetreten. Bitte wende dich kurz an info@gigconnact.de.</p>', '#dc2626');
        }
    });

// TÄGLICHER 3-TAGE-REMINDER FÜR OFFENE ANFRAGEN (Musiker & Veranstalter)
exports.dailyInquiryReminderCheck = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .pubsub.schedule('0 10 * * *')
    .timeZone('Europe/Berlin')
    .onRun(async () => {
        const db = admin.firestore();
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;

        try {
            const snap = await db.collection('mediations')
                .where('status', '==', 'requested')
                .get();

            if (snap.empty) {
                console.log('[dailyInquiryReminderCheck] Keine offenen Anfragen.');
                return null;
            }

            let sentCount = 0;

            for (const doc of snap.docs) {
                const med = { id: doc.id, ...doc.data() };
                if (med.reminder3dSentAt) continue;

                const createdRaw = med.createdAt || med.requestedAt || null;
                const createdMs = createdRaw ? new Date(createdRaw).getTime() : 0;
                if (!createdMs || (nowMs - createdMs) < THREE_DAYS_MS) continue;

                const [evtDoc, musDoc] = await Promise.all([
                    med.eventId ? db.collection('events').doc(med.eventId).get() : Promise.resolve({ exists: false }),
                    med.musicianId ? db.collection('musicians').doc(med.musicianId).get() : Promise.resolve({ exists: false })
                ]);
                const evt = evtDoc.exists ? evtDoc.data() : {};
                const mus = musDoc.exists ? musDoc.data() : {};

                const isRecipientMusician = med.initiatedBy === 'organizer';
                if (isRecipientMusician && mus.isDemo === true) continue;
                if (!isRecipientMusician && evt.isDemo === true) continue;

                const cleanBaseUrl = sanitizeBaseUrl(med.baseUrl);
                const requestsLink = `${cleanBaseUrl}/#/vermittlungen?tab=requests`;
                const eventTitle = med.eventName || evt.name || 'dein Event';
                const isAutoReminder = Boolean(med.autoDispatched || med.autoDispatchedByMusician);
                const remAcc = isAutoReminder ? 'eine Vermittlungsanfrage' : 'eine direkte Anfrage';
                const remDef = isAutoReminder ? 'die Vermittlungsanfrage' : 'die direkte Anfrage';
                const remH2 = isAutoReminder ? 'Erinnerung an deine offene Vermittlungsanfrage 🎵' : 'Erinnerung an deine offene direkte Anfrage 🎵';
                const remSubjMus = isAutoReminder
                    ? `Erinnerung: Offene Vermittlungsanfrage für "${eventTitle}" wartet auf deine Antwort 🎵`
                    : `Erinnerung: Offene direkte Anfrage für "${eventTitle}" wartet auf deine Antwort 🎵`;
                const remBtn = isAutoReminder ? 'Vermittlungsanfrage jetzt ansehen' : 'Direkte Anfrage jetzt ansehen';

                if (isRecipientMusician) {
                    const musContact = await resolveMusicianContactInfo(db, mus, med.musicianCreatorId || mus.creatorId);
                    if (!musContact.email) continue;

                    await sendEmail({
                        to: musContact.email,
                        eventId: med.eventId,
                        musicianId: med.musicianId,
                        subject: remSubjMus,
                        category: 'reminders',
                        html: `
                            <div style="font-family: Arial, sans-serif; padding: 20px; color: #1e293b; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #ffffff;">
                                <h2 style="color: #7c3aed; margin-top: 0;">${remH2}</h2>
                                <p>Hallo ${musContact.name},</p>
                                <p>vor 3 Tagen hast du ${remAcc} für das Event <strong>„${eventTitle}“</strong> erhalten – sie wartet noch auf deine Rückmeldung.</p>
                                <p>Schau dir die Event-Details auf GigConnAct an und gib kurz Bescheid, ob du ${remDef} <strong>annehmen</strong> oder <strong>ablehnen</strong> möchtest.</p>
                                <p style="text-align: center; margin-top: 22px;">
                                    <a href="${requestsLink}" style="background: linear-gradient(135deg, #7c3aed 0%, #6d28d9 100%); color: #ffffff; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">${remBtn}</a>
                                </p>
                            </div>
                        `
                    });
                } else {
                    const orgContact = await resolveOrganizerContactInfo(db, evt, med.eventCreatorId || evt.creatorId);
                    const musContact = await resolveMusicianContactInfo(db, mus, med.musicianCreatorId || mus.creatorId);
                    if (!orgContact.email) continue;
                    const remSubjOrg = isAutoReminder
                        ? `Erinnerung: Vermittlungsanfrage von ${musContact.actName} für "${eventTitle}" wartet auf Antwort 🎵`
                        : `Erinnerung: Direkte Anfrage von ${musContact.actName} für "${eventTitle}" wartet auf Antwort 🎵`;

                    await sendEmail({
                        to: orgContact.email,
                        eventId: med.eventId,
                        musicianId: med.musicianId,
                        subject: remSubjOrg,
                        category: 'reminders',
                        html: `
                            <div style="font-family: Arial, sans-serif; padding: 20px; color: #1e293b; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #ffffff;">
                                <h2 style="color: #2563eb; margin-top: 0;">${remH2}</h2>
                                <p>Hallo ${orgContact.name},</p>
                                <p>vor 3 Tagen hat <strong>${musContact.actName}</strong> ${remAcc} für dein Event <strong>„${eventTitle}“</strong> gesendet – sie wartet noch auf deine Rückmeldung.</p>
                                <p>Schau dir das Musiker-Profil auf GigConnAct an und entscheide mit einem Klick, ob du ${remDef} <strong>annehmen</strong> oder <strong>ablehnen</strong> möchtest.</p>
                                <p style="text-align: center; margin-top: 22px;">
                                    <a href="${requestsLink}" style="background: linear-gradient(135deg, #2563eb 0%, #1d4ed8 100%); color: #ffffff; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">${remBtn}</a>
                                </p>
                            </div>
                        `
                    });
                }

                await doc.ref.update({
                    reminder3dSentAt: nowIso,
                    updatedAt: nowIso
                });
                sentCount++;
            }

            console.log(`[dailyInquiryReminderCheck] Fertig. 3-Tage-Reminder gesendet: ${sentCount}`);
        } catch (err) {
            console.error('[dailyInquiryReminderCheck] Fehler:', err);
        }
        return null;
    });

// PASSWORTLOSE MUSIKER-ERSTELLUNG + DIREKTER STRIPE CHECKOUT FÜR KONTAKTVERMITTLUNGSSERVICE (S / M / L)
exports.createMusicianAutopilotWithProfile = functions
    .region('europe-west3')
    .runWith({ secrets: ['STRIPE_SECRET_KEY', 'RESEND_API_KEY'] })
    .https.onCall(async (data, context) => {
        const { musicianData, planId, targetInquiriesPerWave, baseUrl } = data || {};
        const isFreeAccount = planId === 'free';
        const plan = isFreeAccount ? null : MUSICIAN_AUTOPILOT_PLANS[planId];
        if (!isFreeAccount && !plan) {
            throw new functions.https.HttpsError('invalid-argument', 'Ungültiges Kontaktvermittlungsservice-Paket.');
        }

        const emailRaw = musicianData && musicianData.email ? String(musicianData.email).trim().toLowerCase() : '';
        const contactName = musicianData && musicianData.contactName ? String(musicianData.contactName).trim() : '';
        const bandName = musicianData && musicianData.bandName ? String(musicianData.bandName).trim() : '';
        const locationRaw = musicianData && musicianData.location ? String(musicianData.location).trim() : '';

        if (!emailRaw || !emailRaw.includes('@')) {
            throw new functions.https.HttpsError('invalid-argument', 'Bitte gib eine gültige E-Mail-Adresse an.');
        }
        if (!bandName || !locationRaw) {
            throw new functions.https.HttpsError('invalid-argument', 'Bitte gib mindestens deinen Künstlernamen und Standort an.');
        }

        const stripeKey = (process.env.STRIPE_SECRET_KEY || '').trim();
        if (!isFreeAccount && !stripeKey) {
            throw new functions.https.HttpsError('failed-precondition', 'Stripe ist serverseitig nicht konfiguriert.');
        }

        const authEmail = context.auth && context.auth.token && context.auth.token.email
            ? String(context.auth.token.email).trim().toLowerCase()
            : '';
        if (!authEmail || authEmail !== emailRaw) {
            try {
                return await createPendingOnboardingConfirmation({
                    flowType: 'musician_autopilot',
                    email: emailRaw,
                    displayName: contactName || bandName,
                    summaryTitle: bandName,
                    payload: { musicianData, planId, targetInquiriesPerWave, baseUrl },
                    baseUrl
                });
            } catch (pendErr) {
                console.error('Error creating pending confirmation (musician_autopilot):', pendErr);
                throw new functions.https.HttpsError('internal', pendErr.message || 'Fehler beim Senden des Bestätigungslinks.');
            }
        }

        return await executeMusicianAutopilotWithProfileCore({ musicianData, planId, targetInquiriesPerWave, baseUrl }, { markEmailVerified: true });
    });

async function executeMusicianAutopilotWithProfileCore(data, { markEmailVerified = false } = {}) {
        const { musicianData, planId, targetInquiriesPerWave, baseUrl } = data || {};
        const isFreeAccount = planId === 'free';
        const plan = isFreeAccount ? null : MUSICIAN_AUTOPILOT_PLANS[planId];
        if (!isFreeAccount && !plan) {
            throw new functions.https.HttpsError('invalid-argument', 'Ungültiges Kontaktvermittlungsservice-Paket.');
        }

        const emailRaw = musicianData && musicianData.email ? String(musicianData.email).trim().toLowerCase() : '';
        const contactName = musicianData && musicianData.contactName ? String(musicianData.contactName).trim() : '';
        const phoneRaw = musicianData && musicianData.phone ? String(musicianData.phone).trim() : '';
        const bandName = musicianData && musicianData.bandName ? String(musicianData.bandName).trim() : '';
        const locationRaw = musicianData && musicianData.location ? String(musicianData.location).trim() : '';

        const stripeKey = (process.env.STRIPE_SECRET_KEY || '').trim();
        if (!isFreeAccount && !stripeKey) {
            throw new functions.https.HttpsError('failed-precondition', 'Stripe ist serverseitig nicht konfiguriert.');
        }

        const cleanBaseUrl = sanitizeBaseUrl(baseUrl);
        const cleanTarget = Math.max(4, Math.min(20, Number(targetInquiriesPerWave) || 10));
        const db = admin.firestore();
        const now = new Date().toISOString();

        try {
            let userRecord = null;
            let isNewAccount = false;

            try {
                userRecord = await admin.auth().getUserByEmail(emailRaw);
                if (markEmailVerified && !userRecord.emailVerified) {
                    await admin.auth().updateUser(userRecord.uid, { emailVerified: true }).catch(() => {});
                }
            } catch (lookupErr) {
                if (lookupErr.code === 'auth/user-not-found') {
                    isNewAccount = true;
                    userRecord = await admin.auth().createUser({
                        email: emailRaw,
                        displayName: contactName || bandName,
                        emailVerified: Boolean(markEmailVerified)
                    });
                } else {
                    throw lookupErr;
                }
            }

            const uid = userRecord.uid;
            const musicianId = `mus_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

            const nameParts = (contactName || bandName).split(/\s+/);
            const firstName = nameParts[0] || bandName;
            const lastName = nameParts.slice(1).join(' ');

            const userDocRef = db.collection('users').doc(uid);
            const existingUserDoc = await userDocRef.get();
            if (!existingUserDoc.exists) {
                await userDocRef.set({
                    id: uid,
                    role: 'musician',
                    email: emailRaw,
                    firstName: firstName,
                    lastName: lastName,
                    contactName: contactName || bandName,
                    phone: phoneRaw,
                    profileId: musicianId,
                    passwordlessMusician: true,
                    createdAt: now,
                    updatedAt: now
                });
            } else {
                const uUpdate = { updatedAt: now };
                if (!existingUserDoc.data().profileId) uUpdate.profileId = musicianId;
                if (phoneRaw && !existingUserDoc.data().phone) uUpdate.phone = phoneRaw;
                await userDocRef.update(uUpdate);
            }

            const musTypesArr = Array.isArray(musicianData.musicianTypes) && musicianData.musicianTypes.length > 0 ? musicianData.musicianTypes : ['Musiker'];
            const genresArr = Array.isArray(musicianData.genres) && musicianData.genres.length > 0 ? musicianData.genres : ['Pop'];
            const instrumentsArr = Array.isArray(musicianData.instruments) ? musicianData.instruments : [];
            const technikArr = Array.isArray(musicianData.technik) && musicianData.technik.length > 0 ? musicianData.technik : ['nach Vereinbarung'];
            const defaultAvailabilityObj = {
                monday: { available: true, startTime: '18:00', endTime: '23:59' },
                tuesday: { available: true, startTime: '18:00', endTime: '23:59' },
                wednesday: { available: true, startTime: '18:00', endTime: '23:59' },
                thursday: { available: true, startTime: '18:00', endTime: '23:59' },
                friday: { available: true, startTime: '18:00', endTime: '23:59' },
                saturday: { available: true, startTime: '00:01', endTime: '23:59' },
                sunday: { available: true, startTime: '00:01', endTime: '23:59' }
            };
            let normalizedAvailability = defaultAvailabilityObj;
            if (musicianData.availability && typeof musicianData.availability === 'object' && !Array.isArray(musicianData.availability)) {
                const dayKeys = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
                if (dayKeys.some(k => musicianData.availability[k] !== undefined)) {
                    normalizedAvailability = musicianData.availability;
                }
            } else if (Array.isArray(musicianData.availability) && musicianData.availability.length > 0) {
                const deToEn = {
                    montag: 'monday', dienstag: 'tuesday', mittwoch: 'wednesday',
                    donnerstag: 'thursday', freitag: 'friday', samstag: 'saturday', sonntag: 'sunday'
                };
                const selectedSet = new Set(
                    musicianData.availability.map(d => {
                        const low = String(d || '').trim().toLowerCase();
                        return deToEn[low] || low;
                    })
                );
                normalizedAvailability = {};
                ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].forEach(k => {
                    const isAvail = selectedSet.has(k);
                    const isWeekend = k === 'saturday' || k === 'sunday';
                    normalizedAvailability[k] = {
                        available: isAvail,
                        startTime: isAvail ? (isWeekend ? '00:01' : '18:00') : '',
                        endTime: isAvail ? '23:59' : ''
                    };
                });
            }

            const photosArr = Array.isArray(musicianData.photos)
                ? musicianData.photos.filter(p => typeof p === 'string' && !p.startsWith('loading') && p.trim().length > 0)
                : [];
            const videosArr = Array.isArray(musicianData.videos)
                ? musicianData.videos.filter(v => v && v.url && v.url !== 'loading').map(v => ({
                    url: typeof v === 'string' ? v : String(v.url || ''),
                    title: typeof v === 'string' ? '' : String(v.title || '')
                }))
                : [];
            const audiosArr = Array.isArray(musicianData.audios || musicianData.audio)
                ? (musicianData.audios || musicianData.audio).filter(a => a && a.url && a.url !== 'loading').map(a => ({
                    url: typeof a === 'string' ? a : String(a.url || ''),
                    title: typeof a === 'string' ? '' : String(a.title || '')
                }))
                : [];
            const cleanWebsite = musicianData.website ? String(musicianData.website).trim() : '';
            const cleanInstagram = musicianData.instagram ? String(musicianData.instagram).trim() : '';
            const cleanFacebook = musicianData.facebook ? String(musicianData.facebook).trim() : '';
            const cleanYoutube = musicianData.youtube ? String(musicianData.youtube).trim() : '';
            const cleanSpotify = musicianData.spotify ? String(musicianData.spotify).trim() : '';
            const cleanSoundcloud = musicianData.soundcloud ? String(musicianData.soundcloud).trim() : '';

            const musRecord = {
                id: musicianId,
                creatorId: uid,
                name: bandName,
                title: bandName,
                type: musTypesArr[0],
                musicianTypes: musTypesArr,
                location: locationRaw,
                locations: [locationRaw],
                genres: genresArr,
                instruments: instrumentsArr,
                technik: technikArr,
                availability: normalizedAvailability,
                minBudget: Number(musicianData.minBudget) || 0,
                maxBudget: Number(musicianData.maxBudget) || 0,
                budget: Number(musicianData.maxBudget) || Number(musicianData.minBudget) || 0,
                description: musicianData.description ? String(musicianData.description).trim() : '',
                profilePic: photosArr[0] || '',
                image: photosArr[0] || '',
                photos: photosArr,
                videos: videosArr,
                audio: audiosArr,
                website: cleanWebsite,
                instagram: cleanInstagram,
                facebook: cleanFacebook,
                youtube: cleanYoutube,
                spotify: cleanSpotify,
                soundcloud: cleanSoundcloud,
                socialLinks: {
                    website: cleanWebsite,
                    instagram: cleanInstagram,
                    facebook: cleanFacebook,
                    youtube: cleanYoutube,
                    spotify: cleanSpotify,
                    soundcloud: cleanSoundcloud
                },
                contactName: contactName || bandName,
                email: emailRaw,
                phone: phoneRaw,
                hidePhone: Boolean(musicianData.hidePhone),
                createdViaAutopilot: !isFreeAccount,
                inquiryCount: 0,
                maxInquiries: DEFAULT_MUSICIAN_MAX_INQUIRIES,
                isOnline: true,
                createdAt: now,
                updatedAt: now
            };

            await db.collection('musicians').doc(musicianId).set(musRecord);

            // Bei kostenlosem Account verschickt onMusicianProfileCreated automatisch die Willkommens- & ggf. Countdown-Mail.
            // Bei gebuchtem Paket (S/M/L) wird bewusst KEINE Zwischen-Mail vor der Stripe-Zahlung geschickt –
            // der Musiker erhält direkt nach abgeschlossener Zahlung die Aktivierungs-Mail aus activateMusicianAutopilot.

            let customToken = null;
            if (isNewAccount) {
                try {
                    customToken = await admin.auth().createCustomToken(uid);
                } catch (ctErr) {
                    console.warn('[executeMusicianAutopilotWithProfileCore] createCustomToken failed (non-fatal):', ctErr.message);
                }
            }

            if (isFreeAccount) {
                return {
                    success: true,
                    isFreeAccount: true,
                    customToken: customToken,
                    musicianId: musicianId
                };
            }

            const Stripe = require('stripe');
            const stripe = Stripe(stripeKey);

            const session = await stripe.checkout.sessions.create({
                mode: 'payment',
                locale: 'de',
                customer_email: emailRaw,
                payment_intent_data: {
                    description: `GigConnAct ${plan.name} (Einmalzahlung)`,
                    statement_descriptor_suffix: 'SERVICE'
                },
                line_items: [
                    {
                        price_data: {
                            currency: 'eur',
                            unit_amount: plan.priceCents,
                            product_data: {
                                name: `GigConnAct ${plan.name}`,
                                description: `Kontaktvermittlung für ${plan.months} Monate (bis zu ${plan.maxUnlocks} kostenlose Kontaktfreischaltungen inkl. Geld-zurück-Garantie bei weniger als ${plan.minGuaranteeUnlocks || 1} ${(plan.minGuaranteeUnlocks || 1) === 1 ? 'Kontaktvermittlung' : 'Kontaktvermittlungen'}).`
                            }
                        },
                        quantity: 1
                    }
                ],
                metadata: {
                    type: 'musician_autopilot',
                    planId: plan.id,
                    musicianId: musicianId,
                    musicianCreatorId: uid,
                    targetInquiriesPerWave: String(cleanTarget),
                    baseUrl: cleanBaseUrl
                },
                success_url: `${cleanBaseUrl}/#/vermittlungen?autopilot=success&musicianId=${encodeURIComponent(musicianId)}&planId=${encodeURIComponent(plan.id)}&session_id={CHECKOUT_SESSION_ID}`,
                cancel_url: `${cleanBaseUrl}/#/vermittlungen?autopilot=cancelled`
            });

            return {
                url: session.url,
                sessionId: session.id,
                musicianId: musicianId,
                customToken: customToken
            };
        } catch (error) {
            if (error instanceof functions.https.HttpsError) throw error;
            console.error('Error in createMusicianAutopilotWithProfile:', error);
            throw new functions.https.HttpsError('internal', error.message || 'Fehler beim Starten des Kontaktvermittlungsservices.');
        }
}

// FULL RESTART: Alle Events, Musiker & Vermittlungen löschen + 50 neue (Demo)-Profile (25 Musiker + 25 Events) anlegen
exports.resetAndSeedDemoProfilesHttp = functions
    .region('europe-west3')
    .https.onRequest(async (req, res) => {
        const key = req.query.key || (req.body && req.body.key);
        if (key !== 'gigconnact_clean_2026') {
            res.status(403).send('Forbidden');
            return;
        }

        const db = admin.firestore();
        const now = new Date().toISOString();

        async function deleteAllInCollection(colName) {
            const snap = await db.collection(colName).get();
            let deleted = 0;
            let batch = db.batch();
            let opCount = 0;
            for (const doc of snap.docs) {
                batch.delete(doc.ref);
                deleted++;
                opCount++;
                if (opCount >= 400) {
                    await batch.commit();
                    batch = db.batch();
                    opCount = 0;
                }
            }
            if (opCount > 0) await batch.commit();
            return deleted;
        }

        try {
            const deletedEvents = await deleteAllInCollection('events');
            const deletedMusicians = await deleteAllInCollection('musicians');
            const deletedMediations = await deleteAllInCollection('mediations');

            // Alte profileId-Verknüpfungen bei Users zurücksetzen (Accounts bleiben erhalten)
            const usersSnap = await db.collection('users').get();
            let uBatch = db.batch();
            let uOps = 0;
            for (const uDoc of usersSnap.docs) {
                const uData = uDoc.data();
                if (uData && uData.profileId) {
                    uBatch.update(uDoc.ref, { profileId: null, updatedAt: now });
                    uOps++;
                    if (uOps >= 400) {
                        await uBatch.commit();
                        uBatch = db.batch();
                        uOps = 0;
                    }
                }
            }
            if (uOps > 0) await uBatch.commit();

            const demoPhotos = [
                'unsplash_band_stage_1.jpg',
                'unsplash_concert_1.jpg',
                'unsplash_concert_2.jpg',
                'unsplash_concert_3.jpg',
                'unsplash_concert_4.jpg',
                'unsplash_concert_5.jpg',
                'unsplash_concert_lights.jpg',
                'unsplash_crowd_stage.jpg',
                'unsplash_festival_stage.jpg'
            ];

            const musicianSeeds = [
                { name: 'Velvet Grooves (Demo)', city: 'Köln', types: ['Band', 'Coverband'], genres: ['Pop', 'Funk', 'Soul', 'Charts'], instruments: ['Gesang', 'Gitarre', 'Bass', 'Schlagzeug', 'Klavier'], minB: 1200, maxB: 2600, minD: 2, maxD: 5, minP: 50, maxP: 400, desc: 'Energiegeladene 5-köpfige Live-Band aus Köln für Hochzeiten, Galas und Firmenfeiern.' },
                { name: 'DJ Pulse & Beats (Demo)', city: 'Berlin', types: ['DJ'], genres: ['House', 'Dance', 'Charts', '90er', '2000er'], instruments: ['DJ Controller'], minB: 600, maxB: 1400, minD: 3, maxD: 7, minP: 40, maxP: 500, desc: 'Professioneller Open-Format Event- und Hochzeits-DJ mit eigener Licht- und Tonanlage.' },
                { name: 'Clara & Ben Akustik (Demo)', city: 'München', types: ['Duo'], genres: ['Pop', 'Indie', 'Soul', 'Folk'], instruments: ['Akustik', 'Gesang', 'Gitarre'], minB: 650, maxB: 1300, minD: 1, maxD: 3, minP: 20, maxP: 180, desc: 'Gefühlvolles Akustik-Duo für freie Trauungen, Sektempfänge und stilvolle Dinner.' },
                { name: 'Midnight Brass Collective (Demo)', city: 'Hamburg', types: ['Band', 'Big Band'], genres: ['Funk', 'Jazz', 'Soul', 'Pop'], instruments: ['Gesang', 'Saxophon', 'Trompete', 'Bass', 'Schlagzeug'], minB: 1800, maxB: 3500, minD: 2, maxD: 4, minP: 80, maxP: 600, desc: 'Mitreißende Brass- & Partyband aus Hamburg für große Firmenfeiern und Stadtfeste.' },
                { name: 'Lukas Bergmann Piano (Demo)', city: 'Frankfurt am Main', types: ['Solokünstler'], genres: ['Jazz', 'Klassisch', 'Pop', 'Evergreens'], instruments: ['Klavier'], minB: 450, maxB: 950, minD: 1, maxD: 4, minP: 20, maxP: 250, desc: 'Eleganter Bar- und Konzertpianist für Empfänge, Galas und stilvolle Hochzeiten.' },
                { name: 'Elena Vogt Vocals (Demo)', city: 'Stuttgart', types: ['Sänger', 'Solokünstler'], genres: ['Pop', 'Soul', 'Gospel', 'R&B'], instruments: ['Gesang', 'Klavier'], minB: 400, maxB: 900, minD: 0.5, maxD: 2, minP: 20, maxP: 200, desc: 'Ausdrucksstarke Hochzeitssängerin für Kirche, Standesamt und freie Trauungen.' },
                { name: 'Rheinland Rockers (Demo)', city: 'Düsseldorf', types: ['Coverband', 'Band'], genres: ['Rock', '80er', '90er', 'Pop'], instruments: ['Gesang', 'Gitarre', 'Bass', 'Schlagzeug'], minB: 1100, maxB: 2400, minD: 2, maxD: 5, minP: 60, maxP: 500, desc: 'Handgemachter Classic- & Party-Rock für Stadtfeste, Polterabende und Jubiläen.' },
                { name: 'Nordlicht Jazz Trio (Demo)', city: 'Hannover', types: ['Trio', 'Ensemble'], genres: ['Jazz', 'Blues', 'Soul'], instruments: ['Klavier', 'Bass', 'Saxophon'], minB: 850, maxB: 1650, minD: 1.5, maxD: 4, minP: 30, maxP: 250, desc: 'Stilvoller Lounge- und Swing-Jazz für Messen, Firmen-Dinner und Empfänge.' },
                { name: 'Salsa Fuego Band (Demo)', city: 'Leipzig', types: ['Band'], genres: ['Latin', 'Funk', 'Dance'], instruments: ['Gesang', 'Percussion', 'Trompete', 'Bass', 'Gitarre'], minB: 1300, maxB: 2500, minD: 2, maxD: 4, minP: 50, maxP: 400, desc: 'Sommerliche Latin- & Salsa-Rhythmen für Gartenpartys, Sommerfeste und Festivals.' },
                { name: 'DJane Mira Sound (Demo)', city: 'Dresden', types: ['DJ'], genres: ['Elektronisch', 'House', 'Charts', 'Pop'], instruments: ['DJ Controller'], minB: 550, maxB: 1250, minD: 3, maxD: 6, minP: 40, maxP: 350, desc: 'Moderne Club- & Event-DJane mit feinem Gespür für volle Tanzflächen.' },
                { name: 'Alpenklang Partyband (Demo)', city: 'Nürnberg', types: ['Coverband', 'Band'], genres: ['Schlager', 'Pop', 'Rock', 'Evergreens'], instruments: ['Gesang', 'Gitarre', 'Bass', 'Schlagzeug', 'Klavier'], minB: 1400, maxB: 2800, minD: 3, maxD: 5, minP: 100, maxP: 800, desc: 'Stimmungsgaranten für Volksfeste, Oktoberfeste, Hochzeiten und Vereinsfeiern.' },
                { name: 'Saitenzauber Quartett (Demo)', city: 'Bonn', types: ['Ensemble'], genres: ['Klassisch', 'Pop', 'Evergreens'], instruments: ['Geige', 'Cello'], minB: 900, maxB: 1800, minD: 1, maxD: 3, minP: 30, maxP: 300, desc: 'Modernes Streichquartett: von Mozart bis Bridgerton-Pop für Trauungen & Galas.' },
                { name: 'Acoustic Sunset Trio (Demo)', city: 'Freiburg', types: ['Trio'], genres: ['Pop', 'Folk', 'Indie', 'Rock'], instruments: ['Akustik', 'Gesang', 'Gitarre', 'Percussion'], minB: 850, maxB: 1600, minD: 2, maxD: 4, minP: 30, maxP: 200, desc: 'Unplugged-Feeling mit dreistimmigem Gesang für Sommerfeste und Hochzeiten.' },
                { name: 'Max Köhler Saxophon (Demo)', city: 'Münster', types: ['Solokünstler'], genres: ['House', 'Jazz', 'Pop', 'Soul'], instruments: ['Saxophon'], minB: 500, maxB: 1100, minD: 1, maxD: 3, minP: 30, maxP: 300, desc: 'Live-Saxophonist für Sektempfang, Lounge oder als Highlight gemeinsam mit DJ.' },
                { name: 'The Funky Monkeys (Demo)', city: 'Mannheim', types: ['Band', 'Coverband'], genres: ['Funk', 'Soul', 'Dance', 'Charts'], instruments: ['Gesang', 'Gitarre', 'Bass', 'Schlagzeug', 'Saxophon'], minB: 1500, maxB: 2900, minD: 2, maxD: 4, minP: 80, maxP: 500, desc: 'Groovige Funk- & Disco-Showband aus Mannheim mit 100 % Tanzgarantie.' },
                { name: 'Harfenklang Sophie (Demo)', city: 'Augsburg', types: ['Solokünstler'], genres: ['Klassisch', 'Folk', 'Pop'], instruments: ['Harfe', 'Gesang'], minB: 450, maxB: 950, minD: 0.5, maxD: 2, minP: 20, maxP: 180, desc: 'Verzaubernde Harfenmusik für kirchliche & freie Trauungen sowie Sektempfänge.' },
                { name: 'DJ Tom Classic & Modern (Demo)', city: 'Karlsruhe', types: ['DJ'], genres: ['80er', '90er', '2000er', 'Charts', 'Schlager'], instruments: ['DJ Controller'], minB: 500, maxB: 1200, minD: 3, maxD: 7, minP: 30, maxP: 350, desc: 'Erfahrener Hochzeits- und Geburtstags-DJ für gemischtes Publikum jeden Alters.' },
                { name: 'Soul Sisters Duo (Demo)', city: 'Wiesbaden', types: ['Duo', 'Sänger'], genres: ['Soul', 'R&B', 'Pop', 'Gospel'], instruments: ['Gesang', 'Klavier'], minB: 750, maxB: 1450, minD: 1, maxD: 3, minP: 30, maxP: 250, desc: 'Gänsehaut-Stimmen im zweistimmigen Soul- & Pop-Sound für exklusive Events.' },
                { name: 'Ruhrpott Beatbox & Brass (Demo)', city: 'Essen', types: ['Band', 'Showkünstler'], genres: ['Hip Hop', 'Funk', 'Pop', 'Charts'], instruments: ['Gesang', 'Saxophon', 'Trompete', 'Percussion'], minB: 1200, maxB: 2400, minD: 1, maxD: 3, minP: 60, maxP: 500, desc: 'Einzigartige Walking-Act & Bühnenshow für Messen, Firmenfeiern und Stadtfeste.' },
                { name: 'Klangwerk Alleinunterhalter (Demo)', city: 'Dortmund', types: ['Alleinunterhalter'], genres: ['Schlager', 'Evergreens', 'Pop', '80er'], instruments: ['Gesang', 'Klavier', 'Gitarre'], minB: 400, maxB: 900, minD: 2, maxD: 5, minP: 25, maxP: 180, desc: 'Vielseitiger Live-Musiker für runde Geburtstage, Jubiläen und Vereinsfeste.' },
                { name: 'Hanseatic Jazz & Swing (Demo)', city: 'Bremen', types: ['Band', 'Ensemble'], genres: ['Jazz', 'Evergreens', 'Soul'], instruments: ['Gesang', 'Klavier', 'Bass', 'Schlagzeug', 'Saxophon'], minB: 1300, maxB: 2500, minD: 2, maxD: 4, minP: 50, maxP: 350, desc: 'Stilvolle Swing- & Jazzband aus Bremen für Galas, Empfänge und Hochzeiten.' },
                { name: 'Mainz Acoustic Pop Duo (Demo)', city: 'Mainz', types: ['Duo'], genres: ['Pop', 'Charts', 'Indie', '2010er'], instruments: ['Akustik', 'Gesang', 'Gitarre'], minB: 600, maxB: 1200, minD: 1.5, maxD: 3.5, minP: 20, maxP: 150, desc: 'Charmantes Akustik-Duo aus Rheinhessen für Weinguts-Hochzeiten und Gartenfeste.' },
                { name: 'Heidelberg Classical Strings (Demo)', city: 'Heidelberg', types: ['Trio', 'Ensemble'], genres: ['Klassisch', 'Pop'], instruments: ['Geige', 'Cello', 'Klavier'], minB: 800, maxB: 1600, minD: 1, maxD: 3, minP: 25, maxP: 250, desc: 'Kammermusikalisches Trio für Schlösser, Sektempfänge und gehobene Feiern.' },
                { name: 'Donau Groove Coverband (Demo)', city: 'Regensburg', types: ['Coverband', 'Band'], genres: ['Pop', 'Rock', 'Charts', '90er'], instruments: ['Gesang', 'Gitarre', 'Bass', 'Schlagzeug', 'Klavier'], minB: 1350, maxB: 2700, minD: 3, maxD: 5, minP: 80, maxP: 500, desc: 'Professionelle Party- und Hochzeitsband aus Bayern mit eigener Profi-Technik.' },
                { name: 'Franconia Latin & Jazz (Demo)', city: 'Würzburg', types: ['Trio', 'Band'], genres: ['Latin', 'Jazz', 'Soul'], instruments: ['Gitarre', 'Bass', 'Percussion', 'Gesang'], minB: 850, maxB: 1650, minD: 2, maxD: 4, minP: 30, maxP: 220, desc: 'Warme Bossa-Nova- und Latin-Jazz-Klänge für Sommerfeste und Weinabende.' }
            ];

            const eventSeeds = [
                { name: 'Sommerhochzeit am Rhein (Demo)', city: 'Köln', date: '2027-06-19', eventTypes: ['Hochzeit'], musTypes: ['Band', 'Coverband'], genres: ['Pop', 'Funk', 'Charts'], instruments: ['Gesang', 'Gitarre', 'Schlagzeug'], minB: 1200, maxB: 2500, minD: 3, maxD: 5, minP: 80, maxP: 130, orgType: 'Privater Veranstalter', desc: 'Wir feiern unsere Hochzeit in einer schönen Location in Köln und suchen eine mitreißende Live-Band für die Abendparty.' },
                { name: 'Firmen-Sommerfest TechHub (Demo)', city: 'Berlin', date: '2027-07-08', eventTypes: ['Firmenfeier', 'Sommerfest'], musTypes: ['DJ', 'Band'], genres: ['House', 'Pop', 'Funk'], instruments: ['DJ Controller', 'Saxophon'], minB: 800, maxB: 1800, minD: 3, maxD: 5, minP: 100, maxP: 220, orgType: 'Unternehmen', desc: 'Großes Sommerfest auf unserer Dachterrasse in Berlin-Mitte – moderner Sound für entspannten Start und Party.' },
                { name: 'Freie Trauung & Sektempfang (Demo)', city: 'München', date: '2027-05-22', eventTypes: ['Hochzeit'], musTypes: ['Duo', 'Sänger'], genres: ['Pop', 'Soul', 'Indie'], instruments: ['Akustik', 'Gesang', 'Gitarre'], minB: 500, maxB: 1200, minD: 1.5, maxD: 3, minP: 60, maxP: 100, orgType: 'Privater Veranstalter', desc: 'Stilvolle musikalische Begleitung für unsere freie Trauung im Garten und den anschließenden Sektempfang.' },
                { name: 'Hafen-Gala & Kundenabend (Demo)', city: 'Hamburg', date: '2027-09-16', eventTypes: ['Firmenfeier', 'Gala'], musTypes: ['Band', 'Ensemble'], genres: ['Jazz', 'Soul', 'Funk'], instruments: ['Saxophon', 'Klavier', 'Bass'], minB: 1500, maxB: 3200, minD: 2, maxD: 4, minP: 120, maxP: 280, orgType: 'Unternehmen', desc: 'Gehobene Abendveranstaltung in der Hamburger Speicherstadt mit Dinner-Musik und tanzbarem Abschluss.' },
                { name: '40. Geburtstag im Loft (Demo)', city: 'Frankfurt am Main', date: '2027-04-17', eventTypes: ['Geburtstag'], musTypes: ['DJ'], genres: ['90er', '2000er', 'Charts', 'House'], instruments: ['DJ Controller'], minB: 500, maxB: 1100, minD: 4, maxD: 6, minP: 50, maxP: 90, orgType: 'Privater Veranstalter', desc: 'Lockere Geburtstagsparty mit Freunden und Familie – wir wollen eine volle Tanzfläche bis spät in die Nacht!' },
                { name: 'Weingut-Hochzeit im Spätsommer (Demo)', city: 'Stuttgart', date: '2027-08-28', eventTypes: ['Hochzeit'], musTypes: ['Trio', 'Duo'], genres: ['Pop', 'Folk', 'Soul'], instruments: ['Akustik', 'Gesang', 'Gitarre'], minB: 700, maxB: 1500, minD: 2, maxD: 4, minP: 50, maxP: 110, orgType: 'Privater Veranstalter', desc: 'Romantische Feier im Weinberg rund um Stuttgart – entspannte Live-Musik zum Empfang und Dinner.' },
                { name: 'Messe-Aftershow Party (Demo)', city: 'Düsseldorf', date: '2027-10-14', eventTypes: ['Firmenfeier'], musTypes: ['Coverband', 'Band'], genres: ['Rock', 'Pop', '80er', 'Charts'], instruments: ['Gesang', 'Gitarre', 'Bass', 'Schlagzeug'], minB: 1400, maxB: 2800, minD: 2, maxD: 4, minP: 150, maxP: 350, orgType: 'Eventagentur', desc: 'Energetische Aftershow-Party für internationale Messekunden im Herzen von Düsseldorf.' },
                { name: '50-jähriges Firmenjubiläum (Demo)', city: 'Hannover', date: '2027-06-11', eventTypes: ['Firmenfeier', 'Jubiläum'], musTypes: ['Trio', 'Ensemble'], genres: ['Jazz', 'Evergreens', 'Soul'], instruments: ['Klavier', 'Bass', 'Saxophon'], minB: 900, maxB: 1800, minD: 2, maxD: 4, minP: 80, maxP: 180, orgType: 'Unternehmen', desc: 'Festlicher Empfang mit stilvoller Hintergrundmusik zum 50. Bestehen unseres Familienunternehmens.' },
                { name: 'Gartenparty im Grünen (Demo)', city: 'Leipzig', date: '2027-07-24', eventTypes: ['Gartenparty', 'Geburtstag'], musTypes: ['Band', 'Trio'], genres: ['Latin', 'Pop', 'Funk'], instruments: ['Gitarre', 'Percussion', 'Gesang'], minB: 750, maxB: 1600, minD: 2, maxD: 4, minP: 45, maxP: 85, orgType: 'Privater Veranstalter', desc: 'Entspannte Sommer-Gartenparty in Leipzig mit Cocktailbar und grooviger Live-Musik.' },
                { name: 'Herbst-Hochzeit im Schloss (Demo)', city: 'Dresden', date: '2027-09-25', eventTypes: ['Hochzeit'], musTypes: ['DJ', 'Solokünstler'], genres: ['Charts', 'Pop', 'House', '80er'], instruments: ['DJ Controller'], minB: 600, maxB: 1300, minD: 4, maxD: 6, minP: 70, maxP: 120, orgType: 'Privater Veranstalter', desc: 'Hochzeitsfeier in einem Schloss nahe Dresden – wir suchen einen professionellen DJ für die Party.' },
                { name: 'Altstadt-Sommerfest Bühne (Demo)', city: 'Nürnberg', date: '2027-07-17', eventTypes: ['Stadtfest', 'Sommerfest'], musTypes: ['Coverband', 'Band'], genres: ['Pop', 'Rock', 'Schlager', '90er'], instruments: ['Gesang', 'Gitarre', 'Bass', 'Schlagzeug'], minB: 1500, maxB: 3000, minD: 3, maxD: 5, minP: 250, maxP: 600, orgType: 'Verein / Stadt', desc: 'Abend-Headliner für unsere Hauptbühne beim jährlichen Sommerfest in Nürnberg.' },
                { name: 'Kirchliche Trauung & Empfang (Demo)', city: 'Bonn', date: '2027-05-15', eventTypes: ['Hochzeit'], musTypes: ['Ensemble', 'Solokünstler'], genres: ['Klassisch', 'Pop'], instruments: ['Geige', 'Cello'], minB: 700, maxB: 1600, minD: 1, maxD: 2.5, minP: 60, maxP: 120, orgType: 'Privater Veranstalter', desc: 'Streichmusik für unsere Trauung in Bonn und moderne Pop-Arrangements beim Sektempfang.' },
                { name: 'Scheunenhochzeit Schwarzwald (Demo)', city: 'Freiburg', date: '2027-08-14', eventTypes: ['Hochzeit'], musTypes: ['Trio', 'Band'], genres: ['Indie', 'Folk', 'Pop', 'Rock'], instruments: ['Akustik', 'Gesang', 'Gitarre', 'Percussion'], minB: 900, maxB: 1900, minD: 2.5, maxD: 4.5, minP: 65, maxP: 110, orgType: 'Privater Veranstalter', desc: 'Gemütliche Scheunenhochzeit mit entspanntem Akustik-Set am Nachmittag und Party am Abend.' },
                { name: 'Roof-Top Networking Event (Demo)', city: 'Münster', date: '2027-06-24', eventTypes: ['Firmenfeier'], musTypes: ['Solokünstler', 'DJ'], genres: ['House', 'Jazz', 'Soul'], instruments: ['Saxophon', 'DJ Controller'], minB: 550, maxB: 1300, minD: 2, maxD: 4, minP: 60, maxP: 140, orgType: 'Unternehmen', desc: 'Stilvolles Business-Networking in Münster mit coolem Chillout- & Lounge-Saxophon.' },
                { name: 'Große Vereins-Jubiläumsparty (Demo)', city: 'Mannheim', date: '2027-10-02', eventTypes: ['Jubiläum', 'Party'], musTypes: ['Band', 'Coverband'], genres: ['Funk', 'Soul', 'Pop', 'Charts'], instruments: ['Gesang', 'Gitarre', 'Bass', 'Schlagzeug', 'Saxophon'], minB: 1400, maxB: 2800, minD: 3, maxD: 4.5, minP: 150, maxP: 350, orgType: 'Verein', desc: 'Große Jubiläumsparty unseres Sportvereins in Mannheim – wir wünschen uns beste Partystimmung!' },
                { name: 'Standesamt & Sektempfang (Demo)', city: 'Augsburg', date: '2027-04-24', eventTypes: ['Hochzeit'], musTypes: ['Solokünstler', 'Sänger'], genres: ['Klassisch', 'Pop', 'Folk'], instruments: ['Harfe', 'Gesang'], minB: 400, maxB: 950, minD: 1, maxD: 2, minP: 30, maxP: 70, orgType: 'Privater Veranstalter', desc: 'Feierliche musikalische Begleitung für unser Standesamt und den Sektempfang im Innenhof.' },
                { name: '30. Geburtstag Club-Feeling (Demo)', city: 'Karlsruhe', date: '2027-03-20', eventTypes: ['Geburtstag'], musTypes: ['DJ'], genres: ['Charts', '90er', '2000er', 'Dance'], instruments: ['DJ Controller'], minB: 450, maxB: 1000, minD: 4, maxD: 6, minP: 45, maxP: 90, orgType: 'Privater Veranstalter', desc: 'Coole Location gemietet für meinen 30. Geburtstag – jetzt fehlt nur noch der richtige DJ!' },
                { name: 'Charity-Dinner im Kurhaus (Demo)', city: 'Wiesbaden', date: '2027-11-06', eventTypes: ['Gala', 'Firmenfeier'], musTypes: ['Duo', 'Sänger'], genres: ['Soul', 'Jazz', 'Pop'], instruments: ['Gesang', 'Klavier'], minB: 800, maxB: 1600, minD: 1.5, maxD: 3, minP: 100, maxP: 220, orgType: 'Stiftung / Verein', desc: 'Stilvolle Gala zugunsten lokaler Projekte – wir suchen erstklassige Live-Stimmen für den Abend.' },
                { name: 'Innovations-Kongress Abendevent (Demo)', city: 'Essen', date: '2027-09-09', eventTypes: ['Firmenfeier'], musTypes: ['Band', 'Showkünstler'], genres: ['Funk', 'Pop', 'Hip Hop'], instruments: ['Saxophon', 'Trompete', 'Percussion'], minB: 1200, maxB: 2500, minD: 1.5, maxD: 3, minP: 120, maxP: 300, orgType: 'Eventagentur', desc: 'Abwechslungsreicher Live-Act als Überraschungs-Highlight für unsere Kongressgäste in Essen.' },
                { name: '60. Geburtstag im Landhaus (Demo)', city: 'Dortmund', date: '2027-05-29', eventTypes: ['Geburtstag'], musTypes: ['Alleinunterhalter', 'Duo'], genres: ['Evergreens', '80er', 'Pop', 'Schlager'], instruments: ['Gesang', 'Klavier', 'Gitarre'], minB: 450, maxB: 950, minD: 3, maxD: 5, minP: 40, maxP: 80, orgType: 'Privater Veranstalter', desc: 'Herzliche Familienfeier in Dortmund mit guter Stimmung, bekannten Klassikern und Tanzmusik.' },
                { name: 'Weihnachtsfeier am Fluss (Demo)', city: 'Bremen', date: '2027-11-27', eventTypes: ['Firmenfeier', 'Weihnachtsfeier'], musTypes: ['Band', 'Ensemble'], genres: ['Jazz', 'Soul', 'Pop'], instruments: ['Gesang', 'Klavier', 'Bass', 'Saxophon'], minB: 1200, maxB: 2400, minD: 2, maxD: 4, minP: 90, maxP: 180, orgType: 'Unternehmen', desc: 'Festliche Weihnachtsfeier mit Dinner und gemütlicher Live-Musik in Bremen.' },
                { name: 'Weinfest-Hochzeit Rheinhessen (Demo)', city: 'Mainz', date: '2027-08-07', eventTypes: ['Hochzeit'], musTypes: ['Duo', 'Trio'], genres: ['Pop', 'Indie', 'Charts'], instruments: ['Akustik', 'Gesang', 'Gitarre'], minB: 600, maxB: 1300, minD: 2, maxD: 3.5, minP: 55, maxP: 95, orgType: 'Privater Veranstalter', desc: 'Entspannte Sommerhochzeit auf einem Weingut bei Mainz mit sympathischer Akustik-Musik.' },
                { name: 'Schloss-Empfang & Jubiläum (Demo)', city: 'Heidelberg', date: '2027-06-05', eventTypes: ['Jubiläum', 'Gala'], musTypes: ['Trio', 'Ensemble'], genres: ['Klassisch', 'Pop'], instruments: ['Geige', 'Cello', 'Klavier'], minB: 850, maxB: 1700, minD: 1.5, maxD: 3, minP: 60, maxP: 150, orgType: 'Unternehmen', desc: 'Hochwertiger Sektempfang mit Blick über Heidelberg – klassisch-moderne Streich- und Klaviermusik.' },
                { name: 'Herbst-Hochzeit an der Donau (Demo)', city: 'Regensburg', date: '2027-10-09', eventTypes: ['Hochzeit'], musTypes: ['Coverband', 'Band'], genres: ['Pop', 'Rock', 'Charts', '90er'], instruments: ['Gesang', 'Gitarre', 'Bass', 'Schlagzeug'], minB: 1300, maxB: 2600, minD: 3, maxD: 5, minP: 90, maxP: 150, orgType: 'Privater Veranstalter', desc: 'Wir wünschen uns eine professionelle Hochzeitsband, die Alt und Jung gemeinsam auf die Tanzfläche holt.' },
                { name: 'Sommerabend im Weingarten (Demo)', city: 'Würzburg', date: '2027-07-31', eventTypes: ['Sommerfest', 'Gartenparty'], musTypes: ['Trio', 'Band'], genres: ['Latin', 'Jazz', 'Soul'], instruments: ['Gitarre', 'Bass', 'Percussion'], minB: 800, maxB: 1650, minD: 2, maxD: 4, minP: 50, maxP: 120, orgType: 'Eventagentur', desc: 'Mediterraner Sommerabend im Weingarten in Würzburg mit entspannten Latin- und Jazz-Grooves.' }
            ];

            function buildDemoLinksForProfile(name, idx, isEvent) {
                const cleanSlug = String(name || 'gigconnact')
                    .replace(/\(demo\)/gi, '')
                    .toLowerCase()
                    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
                    .replace(/[^a-z0-9]+/g, '')
                    .slice(0, 22) || `demo${idx + 1}`;
                if (isEvent) {
                    const website = `https://www.gigconnact.de/?demo=${cleanSlug}`;
                    const instagram = (idx % 3 !== 2) ? `https://www.instagram.com/${cleanSlug}_event` : '';
                    return {
                        website,
                        instagram,
                        youtube: '',
                        spotify: '',
                        soundcloud: '',
                        socialLinks: { website, instagram, youtube: '', spotify: '', soundcloud: '' }
                    };
                }
                const website = `https://www.gigconnact.de/?demo=${cleanSlug}`;
                const instagram = `https://www.instagram.com/${cleanSlug}_music`;
                const youtube = (idx % 4 !== 3) ? `https://www.youtube.com/@${cleanSlug}` : '';
                const spotify = (idx % 3 !== 2) ? `https://open.spotify.com/search/${encodeURIComponent(String(name || '').replace(/\(demo\)/gi, '').trim())}` : '';
                const soundcloud = (idx % 3 === 1) ? `https://soundcloud.com/${cleanSlug}` : '';
                return {
                    website,
                    instagram,
                    youtube,
                    spotify,
                    soundcloud,
                    socialLinks: { website, instagram, youtube, spotify, soundcloud }
                };
            }

            let batch = db.batch();
            let opCount = 0;

            musicianSeeds.forEach((m, idx) => {
                const id = `mus_demo_2026_${String(idx + 1).padStart(2, '0')}`;
                const photo = demoPhotos[idx % demoPhotos.length];
                const links = buildDemoLinksForProfile(m.name, idx, false);
                const docRef = db.collection('musicians').doc(id);
                batch.set(docRef, {
                    id,
                    creatorId: 'info-gigconnact-admin',
                    email: 'info@gigconnact.de',
                    name: m.name,
                    title: m.name,
                    contactName: 'GigConnAct Demo',
                    type: m.types[0],
                    musicianTypes: m.types,
                    eventTypes: ['Hochzeit', 'Firmenfeier', 'Geburtstag', 'Sommerfest'],
                    location: m.city,
                    locations: [m.city],
                    radius: 150,
                    genres: m.genres,
                    instruments: m.instruments,
                    technik: ['Technik vorhanden'],
                    minDuration: m.minD,
                    maxDuration: m.maxD,
                    duration: m.maxD,
                    minPublikum: m.minP,
                    maxPublikum: m.maxP,
                    minBudget: m.minB,
                    maxBudget: m.maxB,
                    budget: m.maxB,
                    description: m.desc,
                    photos: [photo],
                    image: photo,
                    videos: [],
                    audios: [],
                    ...links,
                    inquiryCount: 0,
                    maxInquiries: DEFAULT_MUSICIAN_MAX_INQUIRIES,
                    isDemo: true,
                    isActive: true,
                    isOnline: true,
                    createdAt: now,
                    updatedAt: now
                });
                opCount++;
            });

            eventSeeds.forEach((e, idx) => {
                const id = `evt_demo_2026_${String(idx + 1).padStart(2, '0')}`;
                const photo = demoPhotos[(idx + 3) % demoPhotos.length];
                const links = buildDemoLinksForProfile(e.name, idx, true);
                const docRef = db.collection('events').doc(id);
                batch.set(docRef, {
                    id,
                    creatorId: 'info-gigconnact-admin',
                    email: 'info@gigconnact.de',
                    name: e.name,
                    title: e.name,
                    type: e.eventTypes[0],
                    eventType: e.eventTypes[0],
                    eventTypes: e.eventTypes,
                    musicianTypes: e.musTypes,
                    location: e.city,
                    locations: [e.city],
                    date: e.date,
                    dates: [e.date],
                    startTime: '18:00',
                    endTime: '23:00',
                    genres: e.genres,
                    instruments: e.instruments,
                    technik: ['Technik ist noch unklar'],
                    minDuration: e.minD,
                    maxDuration: e.maxD,
                    duration: e.maxD,
                    minPublikum: e.minP,
                    maxPublikum: e.maxP,
                    minBudget: e.minB,
                    maxBudget: e.maxB,
                    budget: e.maxB,
                    organizerType: e.orgType,
                    description: e.desc,
                    photos: [photo],
                    image: photo,
                    ...links,
                    inquiryCount: 0,
                    maxInquiries: DEFAULT_EVENT_MAX_INQUIRIES,
                    isDemo: true,
                    isActive: true,
                    isOnline: true,
                    createdAt: now,
                    updatedAt: now
                });
                opCount++;
            });

            await batch.commit();

            res.json({
                success: true,
                deleted: {
                    events: deletedEvents,
                    musicians: deletedMusicians,
                    mediations: deletedMediations
                },
                created: {
                    musicians: musicianSeeds.length,
                    events: eventSeeds.length,
                    total: musicianSeeds.length + eventSeeds.length
                }
            });
        } catch (err) {
            console.error('resetAndSeedDemoProfilesHttp error:', err);
            res.status(500).json({ success: false, error: err.message });
        }
    });

// ADD 100 EXTRA DISTINCT DEMO MUSICIANS + 100 EXTRA DISTINCT DEMO EVENTS (NON-DESTRUCTIVE)
exports.addExtraDemoProfilesHttp = functions
    .region('europe-west3')
    .https.onRequest(async (req, res) => {
        const key = req.query.key || (req.body && req.body.key);
        if (key !== 'gigconnact_clean_2026') {
            res.status(403).send('Forbidden');
            return;
        }

        const db = admin.firestore();
        const now = new Date().toISOString();

        const demoPhotos = [
            'unsplash_band_stage_1.jpg',
            'unsplash_concert_1.jpg',
            'unsplash_concert_2.jpg',
            'unsplash_concert_3.jpg',
            'unsplash_concert_4.jpg',
            'unsplash_concert_5.jpg',
            'unsplash_concert_lights.jpg',
            'unsplash_crowd_stage.jpg',
            'unsplash_festival_stage.jpg'
        ];

        const cities = [
            'Aachen', 'Bielefeld', 'Bochum', 'Wuppertal', 'Mönchengladbach', 'Krefeld', 'Oberhausen', 'Hagen', 'Hamm', 'Mülheim an der Ruhr',
            'Solingen', 'Leverkusen', 'Neuss', 'Paderborn', 'Bottrop', 'Recklinghausen', 'Remscheid', 'Bergisch Gladbach', 'Siegen', 'Gütersloh',
            'Moers', 'Witten', 'Iserlohn', 'Düren', 'Ratingen', 'Lünen', 'Marl', 'Velbert', 'Minden', 'Viersen',
            'Kiel', 'Lübeck', 'Rostock', 'Schwerin', 'Oldenburg', 'Osnabrück', 'Braunschweig', 'Göttingen', 'Wolfsburg', 'Lüneburg',
            'Potsdam', 'Cottbus', 'Magdeburg', 'Halle (Saale)', 'Erfurt', 'Jena', 'Weimar', 'Chemnitz', 'Zwickau', 'Görlitz',
            'Kassel', 'Darmstadt', 'Offenbach am Main', 'Gießen', 'Marburg', 'Fulda', 'Koblenz', 'Trier', 'Kaiserslautern', 'Ludwigshafen',
            'Saarbrücken', 'Ulm', 'Heilbronn', 'Pforzheim', 'Reutlingen', 'Tübingen', 'Konstanz', 'Offenburg', 'Baden-Baden', 'Ravensburg',
            'Ingolstadt', 'Erlangen', 'Fürth', 'Bamberg', 'Bayreuth', 'Passau', 'Landshut', 'Rosenheim', 'Kempten', 'Aschaffenburg',
            'Köln', 'Düsseldorf', 'Dortmund', 'Essen', 'Münster', 'Bonn', 'Berlin', 'Hamburg', 'München', 'Frankfurt am Main',
            'Stuttgart', 'Hannover', 'Leipzig', 'Dresden', 'Nürnberg', 'Bremen', 'Mannheim', 'Karlsruhe', 'Freiburg', 'Mainz'
        ];

        const musicianArchetypes = [
            { types: ['Band', 'Coverband'], genres: ['Pop', 'Funk', 'Charts', '90er'], instruments: ['Gesang', 'Gitarre', 'Bass', 'Schlagzeug', 'Klavier'], eventTypes: ['Hochzeit', 'Firmenfeier', 'Stadtfest', 'Jubiläum'], minB: 1400, maxB: 3200, minD: 2, maxD: 5, minP: 80, maxP: 500, technik: ['Technik vorhanden'], descTpl: (n, c) => `${n} aus ${c} bringt mit professionellem Live-Sound, modernem Pop & Funk sowie eigener Bühnentechnik jede Tanzfläche zum Beben.` },
            { types: ['DJ'], genres: ['House', 'Dance', 'Charts', '2000er', '90er'], instruments: ['DJ Controller'], eventTypes: ['Hochzeit', 'Geburtstag', 'Firmenfeier', 'Sommerfest'], minB: 500, maxB: 1500, minD: 3, maxD: 8, minP: 30, maxP: 450, technik: ['Technik vorhanden'], descTpl: (n, c) => `Open-Format Event- & Hochzeits-DJ ${n} aus ${c}: nahtlose Übergänge, individuelle Musikwünsche und moderne Licht- & Tonanlage inklusive.` },
            { types: ['Duo'], genres: ['Pop', 'Indie', 'Folk', 'Soul'], instruments: ['Akustik', 'Gesang', 'Gitarre'], eventTypes: ['Hochzeit', 'Gartenparty', 'Sommerfest', 'Geburtstag'], minB: 550, maxB: 1350, minD: 1, maxD: 3.5, minP: 20, maxP: 180, technik: ['Technik vorhanden'], descTpl: (n, c) => `Warmes Unplugged-Feeling aus ${c}: ${n} begleitet freie Trauungen, Sektempfänge und entspannte Sommerabende mit zweistimmigem Gesang.` },
            { types: ['Trio', 'Ensemble'], genres: ['Jazz', 'Blues', 'Soul', 'Evergreens'], instruments: ['Klavier', 'Kontrabass', 'Saxophon'], eventTypes: ['Firmenfeier', 'Gala', 'Hochzeit', 'Jubiläum'], minB: 900, maxB: 2100, minD: 1.5, maxD: 4, minP: 30, maxP: 300, technik: ['Technik nach Vereinbarung'], descTpl: (n, c) => `Stilvoller Dinner- & Lounge-Jazz aus ${c}: ${n} sorgt für gehobene Atmosphäre bei Galas, Empfängen und Business-Events.` },
            { types: ['Solokünstler', 'Sänger'], genres: ['Pop', 'Soul', 'Gospel', 'R&B'], instruments: ['Gesang', 'Klavier'], eventTypes: ['Hochzeit', 'Geburtstag', 'Gala', 'Jubiläum'], minB: 350, maxB: 950, minD: 0.5, maxD: 2.5, minP: 20, maxP: 220, technik: ['Technik vorhanden'], descTpl: (n, c) => `Emotionale Live-Stimme aus ${c}: ${n} singt eure Wunschsongs bei kirchlichen & freien Trauungen, Taufen und stilvollen Feiern.` },
            { types: ['Band', 'Big Band'], genres: ['Funk', 'Soul', 'Jazz', 'Dance'], instruments: ['Gesang', 'Saxophon', 'Trompete', 'Bass', 'Schlagzeug'], eventTypes: ['Gala', 'Firmenfeier', 'Stadtfest', 'Hochzeit'], minB: 2000, maxB: 4600, minD: 2, maxD: 4.5, minP: 100, maxP: 800, technik: ['Technik nach Vereinbarung'], descTpl: (n, c) => `Druckvolle Bläser-Section & mitreißende Bühnenpräsenz: ${n} aus ${c} macht große Galas, Stadtfeste und Firmenfeiern unvergesslich.` },
            { types: ['Coverband', 'Band'], genres: ['Rock', '80er', '90er', 'Pop'], instruments: ['Gesang', 'Gitarre', 'Bass', 'Schlagzeug'], eventTypes: ['Stadtfest', 'Sommerfest', 'Geburtstag', 'Firmenfeier'], minB: 1100, maxB: 2600, minD: 2, maxD: 5, minP: 60, maxP: 600, technik: ['Technik vorhanden'], descTpl: (n, c) => `100 % handgemachter Classic- & Party-Rock aus ${c}: ${n} liefert ehrliche Live-Energie von den 80ern bis zu aktuellen Rock-Hymnen.` },
            { types: ['Ensemble'], genres: ['Klassisch', 'Pop', 'Evergreens'], instruments: ['Geige', 'Cello', 'Klavier'], eventTypes: ['Hochzeit', 'Gala', 'Firmenfeier', 'Jubiläum'], minB: 800, maxB: 1900, minD: 1, maxD: 3, minP: 25, maxP: 350, technik: ['Technik ist nicht vorhanden'], descTpl: (n, c) => `Klassische Eleganz trifft moderne Pop-Arrangements: ${n} aus ${c} veredelt Trauungen, Schloss-Empfänge und Kulturabende.` },
            { types: ['Band'], genres: ['Latin', 'Reggae', 'Funk', 'Dance'], instruments: ['Gesang', 'Percussion', 'Gitarre', 'Bass', 'Trompete'], eventTypes: ['Sommerfest', 'Gartenparty', 'Stadtfest', 'Hochzeit'], minB: 1200, maxB: 2700, minD: 2, maxD: 4, minP: 50, maxP: 450, technik: ['Technik vorhanden'], descTpl: (n, c) => `Urlaubsfeeling pur aus ${c}: ${n} begeistert mit Salsa, Bossa Nova und sonnigen Latin-Grooves für Sommerfeste und Open-Airs.` },
            { types: ['Solokünstler'], genres: ['House', 'Elektronisch', 'Jazz', 'Pop'], instruments: ['Saxophon'], eventTypes: ['Firmenfeier', 'Hochzeit', 'Sommerfest', 'Gala'], minB: 450, maxB: 1200, minD: 1, maxD: 3.5, minP: 30, maxP: 350, technik: ['Technik vorhanden'], descTpl: (n, c) => `Live-Saxophon aus ${c} – solo zum Sektempfang oder energiegeladen im Zusammenspiel mit DJ für den perfekten Club- & Lounge-Vibe.` },
            { types: ['Alleinunterhalter'], genres: ['Schlager', 'Evergreens', '80er', 'Pop'], instruments: ['Gesang', 'Klavier', 'Akkordeon'], eventTypes: ['Geburtstag', 'Jubiläum', 'Hochzeit', 'Sommerfest'], minB: 400, maxB: 1000, minD: 2, maxD: 6, minP: 25, maxP: 200, technik: ['Technik vorhanden'], descTpl: (n, c) => `Beste Unterhaltung für alle Generationen: ${n} aus ${c} sorgt mit Mitsing-Klassikern, Tanzrunden und sympathischer Moderation für Stimmung.` },
            { types: ['Trio'], genres: ['Country', 'Folk', 'Rock', 'Indie'], instruments: ['Akustik', 'Gitarre', 'Kontrabass', 'Gesang'], eventTypes: ['Gartenparty', 'Sommerfest', 'Hochzeit', 'Geburtstag'], minB: 750, maxB: 1700, minD: 1.5, maxD: 4, minP: 30, maxP: 250, technik: ['Technik vorhanden'], descTpl: (n, c) => `Authentischer Acoustic-Folk & Modern Country aus ${c}: ${n} bringt Lagerfeuer-Charme und tanzbare Rhythmen auf jede Scheunen- oder Gartenparty.` },
            { types: ['DJ'], genres: ['Elektronisch', 'House', 'Hip Hop', 'R&B'], instruments: ['DJ Controller'], eventTypes: ['Firmenfeier', 'Geburtstag', 'Sommerfest', 'Hochzeit'], minB: 600, maxB: 1650, minD: 3, maxD: 7, minP: 40, maxP: 500, technik: ['Technik vorhanden'], descTpl: (n, c) => `Club-erfahrener Sound-Architekt aus ${c}: ${n} mixt Deep House, Urban Beats und moderne Party-Classics passgenau für euer Publikum.` },
            { types: ['Solokünstler'], genres: ['Klassisch', 'Folk', 'Pop'], instruments: ['Harfe', 'Querflöte'], eventTypes: ['Hochzeit', 'Gala', 'Jubiläum'], minB: 450, maxB: 1100, minD: 0.5, maxD: 2.5, minP: 15, maxP: 180, technik: ['Technik nach Vereinbarung'], descTpl: (n, c) => `Zarte, festliche Klänge aus ${c}: ${n} schafft mit feiner Instrumentalmusik Gänsehaut-Momente bei Trauungen und exklusiven Empfängen.` },
            { types: ['Band', 'Showkünstler'], genres: ['Hip Hop', 'Funk', 'Pop', 'Charts'], instruments: ['Gesang', 'Percussion', 'Saxophon', 'Trompete'], eventTypes: ['Firmenfeier', 'Stadtfest', 'Sommerfest', 'Gala'], minB: 1500, maxB: 3400, minD: 1, maxD: 3, minP: 80, maxP: 700, technik: ['Technik nach Vereinbarung'], descTpl: (n, c) => `Interaktive Mobile- & Bühnenshow aus ${c}: ${n} verbindet Urban Brass, Beatbox und Live-Vocals zu einem echten Event-Highlight.` }
        ];

        const musicianNames = [
            'Amber Pulse Band', 'DJ Keno Velvet', 'Lina & Jonas Akustik', 'Blue Note Syndicate', 'Hannah Stern Vocals',
            'Brass Factory Collective', 'Iron Bridge Rockers', 'Vivaldi Modern Quartet', 'Tropicana Groove Squad', 'Fabian Lenz Sax',
            'Heiko Sommer Live', 'Timberline Folk Trio', 'DJane Nala Deep', 'Miriam Harfe & Klang', 'Streetbeat Brass Crew',
            'Neon Horizon Coverband', 'DJ Marco Sundown', 'Tabea & Finn Unplugged', 'Golden Era Jazz Trio', 'Svenja Berg Gesang',
            'Metropolis Horn Section', 'Asphalt Echo Rock', 'Aurelia Streich-Ensemble', 'Ritmo del Sol Band', 'Tobias Kraft Saxophon',
            'Bernd Walter Musik', 'Wildflower Acoustic Trio', 'DJ Lio Urban', 'Clara Flöte & Harfe', 'Urban Rhythm Collective',
            'Starlight Groove Band', 'DJane Vika Beats', 'Mila & Paul Duo', 'Swinging Loft Trio', 'Nadine Koch Soul',
            'Grand Royale Showband', 'Backstage Rebels', 'Kammerklang Nord', 'Bossa Breeze Band', 'Julian Reimann Sax',
            'Stefan Krause Entertainer', 'Pinewood Country Trio', 'DJ Felix Nightshift', 'Elisa Saitenspiel', 'Pulse & Brass Show',
            'Silverline Partyband', 'DJane Tilda House', 'Lea & Moritz Akustik', 'Midnight Velvet Jazz', 'Kerstin Lindner Vocals',
            'Downtown Big Band', 'Voltage 80s Rockband', 'Sinfonietta Chic', 'Caribe Fusion Live', 'Nico Weber Live-Sax',
            'Thomas Becker Musikshow', 'Cedar Creek Folk', 'DJ Samir Clubsound', 'Sofie Klassik Solo', 'Flashmob Brass Band',
            'Electric Avenue Band', 'DJ Yannick Prime', 'Anja & Timo Duo', 'Harbor Swing Quartet', 'Melissa Wolf Gesang',
            'Imperial Soul Orchestra', 'Redline Classic Rock', 'Barock & Pop Strings', 'Havana Nights Band', 'Lukas Horn Saxophon',
            'Jürgen Klein Live-Musik', 'Oakridge Acoustic Trio', 'DJane Zoe Groove', 'Amelie Harfenmusik', 'Groove Patrol Showact',
            'Crystal Sound Coverband', 'DJ Timo Allround', 'Nora & Ben Akustik', 'Espresso Jazz Collective', 'Chiara Rossi Vocals',
            'Royal Brass Experience', 'Thunderroad Rockers', 'Klangbogen Quartett', 'Samba Nova Band', 'Philipp Stein Sax',
            'Ralf Neumann Entertainer', 'Meadowlark Indie Trio', 'DJ Matteo Flow', 'Helena Konzert-Solo', 'Beatbox & Horns Live',
            'Vibe Makers Partyband', 'DJane Kira Sunset', 'Emma & Lukas Duo', 'Smooth Lounge Trio', 'Sarah Winter Soul',
            'Prestige Gala Band', 'Highway 90s Cover', 'Elegance Streichtrio', 'Sol y Mar Latinband', 'David Berger Saxophon'
        ];

        const eventArchetypes = [
            { eventTypes: ['Hochzeit'], musTypes: ['Band', 'Coverband'], genres: ['Pop', 'Funk', 'Charts', '90er'], instruments: ['Gesang', 'Gitarre', 'Bass', 'Schlagzeug'], minB: 1300, maxB: 2900, minD: 3, maxD: 5, minP: 70, maxP: 160, orgType: 'Privater Veranstalter', technik: ['Technik ist nicht vorhanden'], descTpl: (t, c) => `Für unsere Feier „${t}“ in ${c} suchen wir eine energiegeladene Live-Band, die unsere Gäste ab dem Eröffnungstanz auf die Tanzfläche holt.` },
            { eventTypes: ['Firmenfeier', 'Sommerfest'], musTypes: ['DJ', 'Solokünstler'], genres: ['House', 'Pop', 'Funk', 'Charts'], instruments: ['DJ Controller', 'Saxophon'], minB: 700, maxB: 1900, minD: 3, maxD: 6, minP: 80, maxP: 260, orgType: 'Firma', technik: ['Technik ist noch unklar'], descTpl: (t, c) => `Beim Event „${t}“ in ${c} wünschen wir uns modernen Lounge-Sound zum Start und tanzbare Beats für den späteren Abend.` },
            { eventTypes: ['Hochzeit'], musTypes: ['Duo', 'Sänger'], genres: ['Pop', 'Soul', 'Indie', 'Folk'], instruments: ['Akustik', 'Gesang', 'Gitarre'], minB: 450, maxB: 1200, minD: 1, maxD: 3, minP: 40, maxP: 110, orgType: 'Privater Veranstalter', technik: ['Technik ist nicht vorhanden'], descTpl: (t, c) => `Wir planen „${t}“ in ${c} und suchen gefühlvolle Live-Musik für unsere Trauung und den anschließenden Sektempfang im Freien.` },
            { eventTypes: ['Gala', 'Firmenfeier'], musTypes: ['Trio', 'Ensemble', 'Band'], genres: ['Jazz', 'Soul', 'Evergreens', 'Klassisch'], instruments: ['Klavier', 'Kontrabass', 'Saxophon'], minB: 1100, maxB: 2800, minD: 2, maxD: 4, minP: 90, maxP: 320, orgType: 'Event-Agentur', technik: ['Technik ist vorhanden'], descTpl: (t, c) => `Stilvolle Abendveranstaltung „${t}“ in ${c}: Wir suchen professionelle Musiker für Empfang, Dinner-Begleitung und gehobenes Ambiente.` },
            { eventTypes: ['Geburtstag'], musTypes: ['DJ'], genres: ['80er', '90er', '2000er', 'Charts', 'Dance'], instruments: ['DJ Controller'], minB: 450, maxB: 1150, minD: 4, maxD: 7, minP: 40, maxP: 110, orgType: 'Privater Veranstalter', technik: ['Technik ist nicht vorhanden'], descTpl: (t, c) => `Für „${t}“ in ${c} suchen wir einen zuverlässigen Party-DJ mit eigener Anlage, der auf Musikwünsche eingeht und für volle Tanzflächen sorgt.` },
            { eventTypes: ['Stadtfest', 'Sommerfest'], musTypes: ['Coverband', 'Band'], genres: ['Rock', 'Pop', '80er', '90er'], instruments: ['Gesang', 'Gitarre', 'Bass', 'Schlagzeug'], minB: 1600, maxB: 3800, minD: 2, maxD: 4.5, minP: 200, maxP: 800, orgType: 'Stadtmarketing', technik: ['Technik ist vorhanden'], descTpl: (t, c) => `Große Open-Air-Bühne bei „${t}“ in ${c}: Bühne und Profi-PA stehen bereit – gesucht wird ein mitreißender Abend-Act für breites Publikum.` },
            { eventTypes: ['Gartenparty', 'Sommerfest'], musTypes: ['Trio', 'Band'], genres: ['Latin', 'Reggae', 'Pop', 'Funk'], instruments: ['Gitarre', 'Percussion', 'Gesang'], minB: 750, maxB: 1750, minD: 2, maxD: 4, minP: 40, maxP: 130, orgType: 'Privater Veranstalter', technik: ['Technik ist noch unklar'], descTpl: (t, c) => `Lockeres Sommer-Feeling bei „${t}“ in ${c}: Wir freuen uns über sympathische Live-Musik mit groovigen Rhythmen im Garten.` },
            { eventTypes: ['Jubiläum', 'Firmenfeier'], musTypes: ['Alleinunterhalter', 'Duo'], genres: ['Evergreens', 'Schlager', 'Pop', '80er'], instruments: ['Gesang', 'Klavier', 'Gitarre'], minB: 450, maxB: 1100, minD: 2.5, maxD: 5, minP: 45, maxP: 120, orgType: 'Verein', technik: ['Technik ist nicht vorhanden'], descTpl: (t, c) => `Herzliche Atmosphäre bei „${t}“ in ${c} – wir suchen vielseitige Live-Musik für gemischtes Publikum von 30 bis 75 Jahren.` },
            { eventTypes: ['Weihnachtsfeier', 'Firmenfeier'], musTypes: ['Band', 'Ensemble', 'Duo'], genres: ['Jazz', 'Soul', 'Pop', 'Klassisch'], instruments: ['Gesang', 'Klavier', 'Saxophon'], minB: 900, maxB: 2200, minD: 2, maxD: 4, minP: 60, maxP: 200, orgType: 'Firma', technik: ['Technik ist noch unklar'], descTpl: (t, c) => `Festlicher Jahresabschluss „${t}“ in ${c}: Gesucht wird ein stilvoller musikalischer Rahmen für Empfang, Essen und gemütlichen Ausklang.` },
            { eventTypes: ['Hochzeit'], musTypes: ['Ensemble', 'Solokünstler'], genres: ['Klassisch', 'Pop', 'Folk'], instruments: ['Geige', 'Cello', 'Harfe'], minB: 550, maxB: 1500, minD: 1, maxD: 2.5, minP: 45, maxP: 130, orgType: 'Hochzeitsplaner', technik: ['Technik ist nicht vorhanden'], descTpl: (t, c) => `Für unsere exklusive Location bei „${t}“ in ${c} suchen wir klassisch-moderne Live-Instrumente für Trauung und Champagnerempfang.` }
        ];

        const eventTitles = [
            'Sommerhochzeit im Gutshof', 'Tech-Summit Afterwork Party', 'Freie Trauung im Rosengarten', 'Herbst-Gala im Palais', '40. Geburtstag Roof-Top Party',
            'Altstadt-Bühnenfest Abendprogramm', 'Mediterrane Gartenparty', '75 Jahre Vereinsjubiläum', 'Festliche Firmen-Weihnachtsfeier', 'Schloss-Trauung & Empfang',
            'Scheunenhochzeit am See', 'Agentur-Sommerfest Open Air', 'Garten-Trauung & Akustik-Brunch', 'Kunden-Dinner & Award-Night', '30. Geburtstag Clubnight',
            'Marktplatz-Konzertabend', 'Cocktail- & BBQ-Gartenfest', 'Goldene Hochzeit im Landgasthof', 'Winter-Lounge Firmenabend', 'Standesamt & Sektempfang Villa',
            'Boho-Hochzeit im Gewächshaus', 'Start-up Launch & Networking', 'Kirchliche Trauung am Nachmittag', 'Architektur-Preisverleihung Gala', '50. Geburtstag im Loft',
            'Hafenfest Hauptbühne Samstag', 'Sommerabend auf der Terrasse', '25-jähriges Firmenjubiläum', 'Weihnachts-Dinner im Hotel', 'Romantische Kapellen-Trauung',
            'Weingut-Hochzeit im Spätsommer', 'Messe-Aussteller Abendevent', 'Freie Trauung im Park', 'Benefiz-Gala Kulturhalle', '35. Geburtstag Privatparty',
            'Bürgerfest Open-Air Highlight', 'Latin-Night im Innenhof', '60. Geburtstag Familienfeier', 'Jahresabschluss-Event Büro', 'Orangerie-Empfang Hochzeit',
            'Hochzeit auf der Burg', 'Corporate Summer Lounge', 'Trauung am Wasser & Empfang', 'Wirtschafts-Empfang Abendgala', '45. Geburtstag Tanzparty',
            'Kulturfestival Abendbühne', 'Sonnige Hofparty mit Freunden', '100 Jahre Sportverein Feier', 'Advents-Empfang für Partner', 'Klosterhof-Trauung & Musik',
            'Moderne Loft-Hochzeit', 'Design-Messe Aftershow', 'Standesamt im Schlossgarten', 'Stiftungs-Dinner im Festsaal', '25. Geburtstag Haus- & Gartenparty',
            'Weinfest Bühnenprogramm', 'Grillfest & Live-Lounge', '40 Jahre Handwerksbetrieb', 'Weihnachts-Cocktailabend', 'Freie Trauung unter Bäumen',
            'Herbsthochzeit im Landhaus', 'Innovation-Day Abendparty', 'Sektempfang auf der Dachterrasse', 'Gala-Abend der Gastronomie', '55. Geburtstag Überraschungsparty',
            'Parkfest Musik-Headliner', 'Sommer-Cocktailparty am Pool', 'Vereins-Sommerjubiläum', 'Festliches Team-Dinner Dezember', 'Kirchentrauung & Kaffeeempfang',
            'Traumhochzeit im Herrenhaus', 'Mitarbeiterfest Campus-Wiese', 'Intime Trauung im Weingarten', 'Kammer-Gala im Konzerthaus', '30. Geburtstag Retro-Party',
            'Straßenfest Live-Bühne', 'Laue Sommernacht im Hof', 'Silberhochzeit im Festzelt', 'Nikolaus- & Jahresfeier Firma', 'Pavillon-Trauung am See',
            'Festival-Hochzeit im Grünen', 'Partner-Kongress Abendprogramm', 'Freie Trauung & Acoustic-Set', 'Neujahrs-Empfang & Dinner', '40. Geburtstag Scheunenparty',
            'Seefest Open-Air Abendshow', 'Garten-Vernissage & Live-Sound', '50 Jahre Musik- & Kulturverein', 'Winterzauber Firmenfeier', 'Schlosskapelle & Aperitif',
            'Elegante Abendhochzeit', 'Business-BBQ & Sundowner', 'Trauung im Botanischen Garten', 'Charity-Abend im Kurhaus', '60. Geburtstag im Wintergarten',
            'Stadtpark-Sommerkonzert', 'Sunset-Party im Biergarten', '30 Jahre Familienunternehmen', 'Weihnachts-Gala mit Live-Musik', 'Villa-Trauung & Sektempfang'
        ];

        function buildDemoLinks(name, idx, isEvent) {
            const slug = String(name || 'gigconnact')
                .toLowerCase()
                .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
                .replace(/[^a-z0-9]+/g, '')
                .slice(0, 24) || `demo27_${idx + 1}`;
            if (isEvent) {
                const website = `https://www.gigconnact.de/?demo=${slug}`;
                const instagram = (idx % 3 !== 2) ? `https://www.instagram.com/${slug}_event` : '';
                return { website, instagram, youtube: '', spotify: '', soundcloud: '', socialLinks: { website, instagram, youtube: '', spotify: '', soundcloud: '' } };
            }
            const website = `https://www.gigconnact.de/?demo=${slug}`;
            const instagram = `https://www.instagram.com/${slug}_music`;
            const youtube = (idx % 3 !== 2) ? `https://www.youtube.com/@${slug}` : '';
            const spotify = (idx % 2 === 0) ? `https://open.spotify.com/search/${encodeURIComponent(name)}` : '';
            const soundcloud = (idx % 4 === 1) ? `https://soundcloud.com/${slug}` : '';
            return { website, instagram, youtube, spotify, soundcloud, socialLinks: { website, instagram, youtube, spotify, soundcloud } };
        }

        try {
            // Batch 1: 100 distinct musicians
            const musBatch = db.batch();
            for (let i = 0; i < 100; i++) {
                const id = `mus_demo_2027_${String(i + 1).padStart(3, '0')}`;
                const baseName = musicianNames[i];
                const fullName = `${baseName} (Demo)`;
                const city = cities[i % cities.length];
                const arch = musicianArchetypes[i % musicianArchetypes.length];
                const budgetShift = ((i * 73) % 5) * 100;
                const minB = arch.minB + budgetShift;
                const maxB = Math.min(5000, arch.maxB + budgetShift);
                const photo1 = demoPhotos[i % demoPhotos.length];
                const photo2 = demoPhotos[(i + 4) % demoPhotos.length];
                const links = buildDemoLinks(baseName, i, false);
                const radius = [50, 100, 150, 200, 250, 300][i % 6];

                musBatch.set(db.collection('musicians').doc(id), {
                    id,
                    creatorId: 'info-gigconnact-admin',
                    email: 'info@gigconnact.de',
                    name: fullName,
                    title: fullName,
                    contactName: 'GigConnAct Demo',
                    type: arch.types[0],
                    musicianTypes: arch.types,
                    eventTypes: arch.eventTypes,
                    location: city,
                    locations: [city],
                    radius,
                    genres: arch.genres,
                    instruments: arch.instruments,
                    technik: arch.technik,
                    minDuration: arch.minD,
                    maxDuration: arch.maxD,
                    duration: arch.maxD,
                    minPublikum: arch.minP,
                    maxPublikum: arch.maxP,
                    minBudget: minB,
                    maxBudget: maxB,
                    budget: maxB,
                    description: arch.descTpl(baseName, city),
                    photos: [photo1, photo2],
                    image: photo1,
                    videos: [],
                    audios: [],
                    ...links,
                    inquiryCount: 0,
                    maxInquiries: DEFAULT_MUSICIAN_MAX_INQUIRIES,
                    isDemo: true,
                    isActive: true,
                    isOnline: true,
                    createdAt: now,
                    updatedAt: now
                });
            }
            await musBatch.commit();

            // Batch 2: 100 distinct events
            const evtBatch = db.batch();
            for (let i = 0; i < 100; i++) {
                const id = `evt_demo_2027_${String(i + 1).padStart(3, '0')}`;
                const baseTitle = eventTitles[i];
                const fullTitle = `${baseTitle} (Demo)`;
                const city = cities[(i + 17) % cities.length];
                const arch = eventArchetypes[i % eventArchetypes.length];
                const budgetShift = ((i * 61) % 5) * 100;
                const minB = arch.minB + budgetShift;
                const maxB = Math.min(5000, arch.maxB + budgetShift);
                const photo1 = demoPhotos[(i + 2) % demoPhotos.length];
                const photo2 = demoPhotos[(i + 6) % demoPhotos.length];
                const links = buildDemoLinks(baseTitle, i, true);

                // Spread dates across March - December 2027
                const month = 3 + (i % 10);
                const day = 1 + ((i * 7) % 27);
                const dateStr = `2027-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
                const startHour = 14 + (i % 6);
                const endHour = Math.min(23, startHour + 4);

                evtBatch.set(db.collection('events').doc(id), {
                    id,
                    creatorId: 'info-gigconnact-admin',
                    email: 'info@gigconnact.de',
                    name: fullTitle,
                    title: fullTitle,
                    type: arch.eventTypes[0],
                    eventType: arch.eventTypes[0],
                    eventTypes: arch.eventTypes,
                    musicianTypes: arch.musTypes,
                    location: city,
                    locations: [city],
                    date: dateStr,
                    dates: [dateStr],
                    startTime: `${String(startHour).padStart(2, '0')}:00`,
                    endTime: `${String(endHour).padStart(2, '0')}:00`,
                    genres: arch.genres,
                    instruments: arch.instruments,
                    technik: arch.technik,
                    minDuration: arch.minD,
                    maxDuration: arch.maxD,
                    duration: arch.maxD,
                    minPublikum: arch.minP,
                    maxPublikum: arch.maxP,
                    minBudget: minB,
                    maxBudget: maxB,
                    budget: maxB,
                    organizerType: arch.orgType,
                    description: arch.descTpl(baseTitle, city),
                    photos: [photo1, photo2],
                    image: photo1,
                    ...links,
                    inquiryCount: 0,
                    maxInquiries: DEFAULT_EVENT_MAX_INQUIRIES,
                    isDemo: true,
                    isActive: true,
                    isOnline: true,
                    createdAt: now,
                    updatedAt: now
                });
            }
            await evtBatch.commit();

            res.json({
                success: true,
                created: {
                    musicians: 100,
                    events: 100,
                    total: 200
                }
            });
        } catch (err) {
            console.error('addExtraDemoProfilesHttp error:', err);
            res.status(500).json({ success: false, error: err.message });
        }
    });

// Bestehende Demo-Profile in Firestore um Demo-Links (Homepage, Instagram, YouTube, Spotify, SoundCloud) ergänzen (ohne echte Profile anzufassen)
exports.updateDemoSocialLinksHttp = functions
    .region('europe-west3')
    .https.onRequest(async (req, res) => {
        const key = req.query.key || (req.body && req.body.key);
        if (key !== 'gigconnact_clean_2026') {
            res.status(403).send('Forbidden');
            return;
        }
        const db = admin.firestore();
        const now = new Date().toISOString();

        function makeLinks(name, idx, isEvent) {
            const cleanSlug = String(name || 'gigconnact')
                .replace(/\(demo\)/gi, '')
                .toLowerCase()
                .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
                .replace(/[^a-z0-9]+/g, '')
                .slice(0, 22) || `demo${idx + 1}`;
            if (isEvent) {
                const website = `https://www.gigconnact.de/?demo=${cleanSlug}`;
                const instagram = (idx % 3 !== 2) ? `https://www.instagram.com/${cleanSlug}_event` : '';
                return {
                    website,
                    instagram,
                    youtube: '',
                    spotify: '',
                    soundcloud: '',
                    socialLinks: { website, instagram, youtube: '', spotify: '', soundcloud: '' }
                };
            }
            const website = `https://www.gigconnact.de/?demo=${cleanSlug}`;
            const instagram = `https://www.instagram.com/${cleanSlug}_music`;
            const youtube = (idx % 4 !== 3) ? `https://www.youtube.com/@${cleanSlug}` : '';
            const spotify = (idx % 3 !== 2) ? `https://open.spotify.com/search/${encodeURIComponent(String(name || '').replace(/\(demo\)/gi, '').trim())}` : '';
            const soundcloud = (idx % 3 === 1) ? `https://soundcloud.com/${cleanSlug}` : '';
            return {
                website,
                instagram,
                youtube,
                spotify,
                soundcloud,
                socialLinks: { website, instagram, youtube, spotify, soundcloud }
            };
        }

        try {
            const [musSnap, evtSnap] = await Promise.all([
                db.collection('musicians').where('isDemo', '==', true).get(),
                db.collection('events').where('isDemo', '==', true).get()
            ]);

            const batch = db.batch();
            let updatedMusicians = 0;
            let updatedEvents = 0;

            musSnap.docs.forEach((doc, idx) => {
                const data = doc.data() || {};
                const links = makeLinks(data.name || data.title || doc.id, idx, false);
                batch.set(doc.ref, { ...links, updatedAt: now }, { merge: true });
                updatedMusicians++;
            });

            evtSnap.docs.forEach((doc, idx) => {
                const data = doc.data() || {};
                const links = makeLinks(data.name || data.title || doc.id, idx, true);
                batch.set(doc.ref, { ...links, updatedAt: now }, { merge: true });
                updatedEvents++;
            });

            await batch.commit();
            res.json({ success: true, updatedMusicians, updatedEvents, total: updatedMusicians + updatedEvents });
        } catch (err) {
            console.error('updateDemoSocialLinksHttp error:', err);
            res.status(500).json({ success: false, error: err.message });
        }
    });

// TEST-ENDPOINT: Neue Willkommensmails (Musiker & Veranstalter) an eine Test-Adresse senden
exports.sendTestWelcomeEmailHttp = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .https.onRequest(async (req, res) => {
        const key = req.query.key || (req.body && req.body.key);
        if (key !== 'gigconnact_clean_2026') {
            res.status(403).send('Forbidden');
            return;
        }
        const to = String(req.query.to || 'vibulan22@gmail.com').trim();
        const type = String(req.query.type || 'both').trim();

        try {
            const sent = [];
            if (type === 'musician' || type === 'both') {
                await sendEmail({
                    to,
                    subject: 'Willkommen bei GigConnAct! Dein Musiker-Profil ist online 🎸',
                    html: buildMusicianWelcomeEmailHtml('Vibulan', 'Dein Musiker-Profil')
                });
                sent.push('musician');
            }
            if (type === 'organizer' || type === 'both') {
                await sendEmail({
                    to,
                    subject: 'Dein Event bei GigConnAct ist online! 🎉',
                    html: buildOrganizerWelcomeEmailHtml('Vibulan', 'Dein Event', '')
                });
                sent.push('organizer');
            }
            res.json({ success: true, to, sent });
        } catch (err) {
            console.error('sendTestWelcomeEmailHttp error:', err);
            res.status(500).json({ success: false, error: err.message });
        }
    });

// ==========================================
// TÄGLICHER NRW-APRIL-COUNTDOWN FÜR MUSIKER
// Versandzeitpunkte:
//  - Tag 0 (Registrierung -> via onMusicianProfileCreated)
//  - 1 Monat nach Registrierung (ab Tag 30, wenn > 7 Tage vor 01.04.)
//  - 2 Monate nach Registrierung (ab Tag 60, wenn > 7 Tage vor 01.04.)
//  - 1 Woche vor dem 01. April (daysRemaining === 7)
//  - 1 Tag vor dem 01. April (daysRemaining === 1)
// ==========================================
exports.dailyNrwAprilCountdownCheck = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .pubsub.schedule('0 9 * * *')
    .timeZone('Europe/Berlin')
    .onRun(async () => {
        const db = admin.firestore();
        const now = new Date();
        const nowIso = now.toISOString();

        try {
            const snap = await db.collection('musicians').get();
            if (snap.empty) {
                console.log('[dailyNrwAprilCountdownCheck] Keine Musiker-Profile gefunden.');
                return null;
            }

            let sentCount = 0;

            for (const doc of snap.docs) {
                const musician = doc.data() || {};
                const musicianId = String(doc.id || musician.id || '');

                const isDemoMusician = Boolean(
                    musician.isDemo === true ||
                    musicianId.startsWith('mus_gen_') ||
                    musicianId.startsWith('demo_') ||
                    musicianId === 'mus_1_dup' ||
                    /^mus_(\d+|zero|five)$/.test(musicianId)
                );
                if (isDemoMusician) continue;

                // Ausschließlich an Musiker mit eigenem Account/Profil (nicht für reine Kontaktvermittlungsservice-Buchungen)
                if (musician.createdViaAutopilot === true) continue;

                // Prüfen, ob der zugehörige Account noch existiert (nicht gekündigt/gelöscht)
                const authUid = musician.creatorId || musician.id || musicianId;
                if (authUid && !String(authUid).startsWith('mus_')) {
                    try {
                        await admin.auth().getUser(String(authUid));
                    } catch (authErr) {
                        if (authErr && authErr.code === 'auth/user-not-found') {
                            continue;
                        }
                    }
                }

                const tracking = musician.nrwLaunchCountdown || {};

                const createdRaw = tracking.registeredAt || musician.createdAt || null;
                let createdDate = null;
                if (createdRaw) {
                    createdDate = typeof createdRaw.toDate === 'function' ? createdRaw.toDate() : new Date(createdRaw);
                } else if (doc.createTime && typeof doc.createTime.toDate === 'function') {
                    createdDate = doc.createTime.toDate();
                }
                if (!createdDate || Number.isNaN(createdDate.getTime())) continue;

                const targetIso = tracking.targetDate || getNextAprilFirstIso(createdDate);
                const daysRemaining = getDaysBetweenIsoDates(now, targetIso);

                // Nach dem 01. April keine Countdown-Mails mehr senden
                if (daysRemaining <= 0) continue;

                const daysSinceRegistration = Math.floor((now.getTime() - createdDate.getTime()) / (24 * 60 * 60 * 1000));

                // Priorisierte Ermittlung der heute fälligen Mail (max. 1 Mail pro Tag)
                let stageToSend = null;
                if (daysRemaining === 1 && !tracking.dayBeforeSentAt) {
                    stageToSend = 'dayBefore';
                } else if (daysRemaining === 7 && !tracking.weekBeforeSentAt) {
                    stageToSend = 'weekBefore';
                } else if (daysSinceRegistration >= 60 && daysRemaining > 7 && !tracking.month2SentAt) {
                    stageToSend = 'month2';
                } else if (daysSinceRegistration >= 30 && daysRemaining > 7 && !tracking.month1SentAt) {
                    stageToSend = 'month1';
                }

                if (!stageToSend) continue;

                const userDetails = await getUserDetails(musician.id || musicianId);
                const email = musician.email || (userDetails ? userDetails.email : null);
                const name = musician.contactName || musician.name || (userDetails ? userDetails.name : 'Musiker');
                if (!email) continue;

                const subject = getNrwCountdownSubject(stageToSend, daysRemaining);
                const html = getNrwAprilCountdownEmailHtml({
                    userName: name,
                    profileName: musician.name || 'Dein Act',
                    location: musician.location || 'NRW',
                    daysRemaining,
                    stage: stageToSend,
                    targetDateLabel: '01. April'
                });

                await sendEmail({ to: email, subject, html, category: 'marketing' });

                const sentField = `${stageToSend}SentAt`;
                await doc.ref.set({
                    nrwLaunchCountdown: {
                        isNrw: true,
                        targetDate: targetIso,
                        registeredAt: createdDate.toISOString(),
                        [sentField]: nowIso
                    }
                }, { merge: true });

                sentCount++;
            }

            console.log(`[dailyNrwAprilCountdownCheck] Fertig. Versendete NRW-Countdown-Mails: ${sentCount}`);
            return null;
        } catch (err) {
            console.error('[dailyNrwAprilCountdownCheck] Fehler:', err);
            return null;
        }
    });

// ============================================================================
// ADMIN KONTAKTVERMITTLUNGSSERVICE-MONITOR: WOCHENBERICHT (MONTAG 09:00) + MANUELLER TRIGGER
// ============================================================================
async function sendAdminMediationMonitorReportInternal() {
    const db = admin.firestore();
    const nowMs = Date.now();
    const DAY_MS = 24 * 60 * 60 * 1000;

    const [musSnap, evtSnap, medSnap] = await Promise.all([
        db.collection('musicians').where('autopilotActive', '==', true).get(),
        db.collection('events').where('autoDispatchEnabled', '==', true).get(),
        db.collection('mediations').get()
    ]);

    const allMeds = medSnap.docs.map(d => ({ id: d.id, ...d.data() }));
    const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const parseTs = (v) => {
        if (!v) return null;
        if (typeof v.toDate === 'function') return v.toDate().getTime();
        if (typeof v === 'number') return v;
        const t = new Date(v).getTime();
        return isNaN(t) ? null : t;
    };

    const musRows = musSnap.docs.map(d => {
        const m = { id: d.id, ...d.data() };
        const validUntilMs = parseTs(m.autopilotValidUntil);
        const daysLeft = validUntilMs !== null ? Math.ceil((validUntilMs - nowMs) / DAY_MS) : null;
        const maxU = Number(m.autopilotMaxUnlocks) || (m.autopilotPlan === '12m' ? 12 : (m.autopilotPlan === '6m' ? 6 : 3));
        const minGuarantee = m.autopilotPlan === '12m' ? 3 : (m.autopilotPlan === '6m' ? 2 : 1);
        const rel = allMeds.filter(x => x.musicianId === m.id);
        const unlocked = rel.filter(x => x.status === 'unlocked').length;
        const matched = rel.filter(x => x.status === 'matched').length;
        const requested = rel.filter(x => x.status === 'requested').length;
        const used = Math.max(Number(m.autopilotUnlocksUsed) || 0, unlocked);
        const isCritical = used < minGuarantee && daysLeft !== null && daysLeft <= 30;
        const isWarning = !isCritical && (used < minGuarantee || (daysLeft !== null && daysLeft <= 45 && used < Math.ceil(maxU / 2)));
        const severity = isCritical ? 0 : (isWarning ? 1 : 2);
        return {
            name: m.name || 'Musiker',
            location: m.location || 'Ohne Ort',
            plan: m.autopilotPlanName || m.autopilotPlan || 'Paket',
            used, maxU, requested, matched, unlocked, daysLeft, severity
        };
    }).sort((a, b) => a.severity - b.severity || (a.daysLeft ?? 9999) - (b.daysLeft ?? 9999));

    const evtRows = evtSnap.docs.map(d => {
        const e = { id: d.id, ...d.data() };
        const target = Number(e.autoDispatchTargetOffers || e.maxInquiries) || 5;
        const rel = allMeds.filter(x => x.eventId === e.id);
        const unlocked = rel.filter(x => x.status === 'unlocked').length;
        const matched = rel.filter(x => x.status === 'matched').length;
        const requested = rel.filter(x => x.status === 'requested').length;
        const used = unlocked + matched;
        const rawDate = e.date || (Array.isArray(e.dates) && e.dates[0]) || '';
        const evtMs = parseTs(rawDate);
        const daysLeft = evtMs !== null ? Math.ceil((evtMs - nowMs) / DAY_MS) : null;
        const isCritical = used === 0 && daysLeft !== null && daysLeft <= 14;
        const isWarning = !isCritical && (used === 0 || (daysLeft !== null && daysLeft <= 30 && unlocked === 0));
        const severity = isCritical ? 0 : (isWarning ? 1 : 2);
        return {
            name: e.name || e.title || 'Event',
            location: e.location || 'Ohne Ort',
            date: rawDate || 'Offen',
            used, target, requested, matched, unlocked, daysLeft, severity
        };
    }).sort((a, b) => a.severity - b.severity || (a.daysLeft ?? 9999) - (b.daysLeft ?? 9999));

    const criticalCount = musRows.filter(x => x.severity === 0).length + evtRows.filter(x => x.severity === 0).length;
    const warningCount = musRows.filter(x => x.severity === 1).length + evtRows.filter(x => x.severity === 1).length;
    const iconFor = (sev) => sev === 0 ? '🔴' : (sev === 1 ? '🟡' : '🟢');

    const musHtml = musRows.length > 0 ? musRows.map(r => `
        <tr>
            <td style="padding: 8px; border-bottom: 1px solid #e2e8f0;">${iconFor(r.severity)} <strong>${esc(r.name)}</strong><br><span style="color:#64748b;font-size:12px;">${esc(r.location)} &bull; ${esc(r.plan)}</span></td>
            <td style="padding: 8px; border-bottom: 1px solid #e2e8f0; font-weight: 800; color: #6d28d9; white-space: nowrap;">${r.used} / ${r.maxU}</td>
            <td style="padding: 8px; border-bottom: 1px solid #e2e8f0; font-size: 12px; color: #334155;">${r.requested} angefragt &bull; ${r.matched} Match &bull; ${r.unlocked} vermittelt</td>
            <td style="padding: 8px; border-bottom: 1px solid #e2e8f0; font-size: 12px; font-weight: 700; color: ${r.severity === 0 ? '#dc2626' : '#334155'};">${r.daysLeft !== null ? `${Math.max(0, r.daysLeft)} Tage` : '–'}</td>
        </tr>
    `).join('') : '<tr><td colspan="4" style="padding: 12px; color: #64748b;">Aktuell keine aktiven Musiker-Pakete.</td></tr>';

    const evtHtml = evtRows.length > 0 ? evtRows.map(r => `
        <tr>
            <td style="padding: 8px; border-bottom: 1px solid #e2e8f0;">${iconFor(r.severity)} <strong>${esc(r.name)}</strong><br><span style="color:#64748b;font-size:12px;">${esc(r.location)} &bull; Termin: ${esc(r.date)}</span></td>
            <td style="padding: 8px; border-bottom: 1px solid #e2e8f0; font-weight: 800; color: #2563eb; white-space: nowrap;">${r.used} / ${r.target}</td>
            <td style="padding: 8px; border-bottom: 1px solid #e2e8f0; font-size: 12px; color: #334155;">${r.requested} angefragt &bull; ${r.matched} Match &bull; ${r.unlocked} vermittelt</td>
            <td style="padding: 8px; border-bottom: 1px solid #e2e8f0; font-size: 12px; font-weight: 700; color: ${r.severity === 0 ? '#dc2626' : '#334155'};">${r.daysLeft !== null ? `in ${Math.max(0, r.daysLeft)} Tagen` : '–'}</td>
        </tr>
    `).join('') : '<tr><td colspan="4" style="padding: 12px; color: #64748b;">Aktuell keine aktiven Veranstalter-Events im Auto-Dispatch.</td></tr>';

    const subject = `${criticalCount > 0 ? `🔴 ${criticalCount} kritisch – ` : ''}Kontaktvermittlungsservice-Report (${musRows.length} Musiker · ${evtRows.length} Events)`;
    const html = `
        <div style="font-family: Arial, Helvetica, sans-serif; padding: 24px; color: #1e293b; max-width: 720px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 14px; background: #f8fafc;">
            <h2 style="margin-top: 0; color: #6d28d9;">GigConnAct Kontaktvermittlungsservice-Monitor</h2>
            <p style="font-size: 14px; color: #334155;">
                <strong>Zusammenfassung:</strong> ${musRows.length} aktive Musiker-Pakete &bull; ${evtRows.length} aktive Veranstalter-Events &bull;
                <span style="color: #dc2626; font-weight: 800;">🔴 ${criticalCount} kritisch</span> &bull;
                <span style="color: #d97706; font-weight: 800;">🟡 ${warningCount} beobachten</span>
            </p>
            <h3 style="color: #6d28d9; margin-bottom: 8px;">Musiker-Pakete (${musRows.length})</h3>
            <table style="width: 100%; border-collapse: collapse; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 10px; overflow: hidden; margin-bottom: 20px;">
                <thead><tr style="background: #f5f3ff; text-align: left; font-size: 12px; color: #5b21b6;"><th style="padding: 8px;">Musiker</th><th style="padding: 8px;">Stand</th><th style="padding: 8px;">Pipeline</th><th style="padding: 8px;">Restzeit</th></tr></thead>
                <tbody>${musHtml}</tbody>
            </table>
            <h3 style="color: #2563eb; margin-bottom: 8px;">Veranstalter-Events (${evtRows.length})</h3>
            <table style="width: 100%; border-collapse: collapse; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 10px; overflow: hidden; margin-bottom: 20px;">
                <thead><tr style="background: #eff6ff; text-align: left; font-size: 12px; color: #1d4ed8;"><th style="padding: 8px;">Event</th><th style="padding: 8px;">Stand</th><th style="padding: 8px;">Pipeline</th><th style="padding: 8px;">Termin</th></tr></thead>
                <tbody>${evtHtml}</tbody>
            </table>
            <div style="text-align: center;">
                <a href="https://www.gigconnact.de/#/profile" style="display: inline-block; padding: 10px 20px; border-radius: 999px; background: #6d28d9; color: #ffffff; text-decoration: none; font-weight: 700; font-size: 14px;">Im Admin-Reporting öffnen</a>
            </div>
        </div>
    `;

    await sendEmail({
        to: 'info@gigconnact.de',
        subject,
        html,
        skipMirror: true
    });

    return {
        musicianActive: musRows.length,
        organizerActive: evtRows.length,
        criticalCount,
        warningCount
    };
}

exports.weeklyAdminMediationMonitorCheck = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .pubsub.schedule('0 9 * * 1')
    .timeZone('Europe/Berlin')
    .onRun(async () => {
        console.log('[weeklyAdminMediationMonitorCheck] Starte wöchentlichen Kontaktvermittlungsservice-Report...');
        const res = await sendAdminMediationMonitorReportInternal();
        console.log('[weeklyAdminMediationMonitorCheck] Fertig:', JSON.stringify(res));
        return null;
    });

exports.triggerAdminMediationMonitor = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .https.onCall(async (data, context) => {
        if (!context.auth || !context.auth.token || !isAdminEmail(context.auth.token.email)) {
            throw new functions.https.HttpsError('permission-denied', 'Nur für Administratoren erlaubt.');
        }
        return await sendAdminMediationMonitorReportInternal();
    });

// ============================================================================
// 1-KLICK-ABMELDUNG FÜR OPTIONALE E-MAILS (RFC 8058 POST + Browser GET)
// ============================================================================
exports.unsubscribeEmailHttp = functions
    .region('europe-west3')
    .runWith({ secrets: ['RESEND_API_KEY'] })
    .https.onRequest(async (req, res) => {
        const escapeHtml = (str) => String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');

        try {
            const rawEmail = req.query.email || (req.body && req.body.email) || '';
            const rawCat = req.query.cat || (req.body && req.body.cat) || 'all';
            const rawSig = req.query.sig || (req.body && req.body.sig) || '';
            const action = String(req.query.action || 'unsubscribe').trim().toLowerCase();

            const email = normalizeEmailAddress(rawEmail);
            const category = ['matches', 'marketing', 'reminders', 'all'].includes(String(rawCat).trim().toLowerCase())
                ? String(rawCat).trim().toLowerCase()
                : 'all';

            if (!email || !email.includes('@') || !verifyUnsubscribeToken(email, category, rawSig)) {
                return res.status(400).send(`<!DOCTYPE html>
<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ungültiger Abmeldelink – GigConnAct</title></head>
<body style="font-family:Arial,sans-serif;background:#0f172a;color:#f8fafc;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px;">
  <div style="max-width:480px;width:100%;background:#1e293b;border:1px solid #334155;border-radius:16px;padding:32px;text-align:center;">
    <img src="https://gigconnact.de/discoball.png" alt="GigConnAct" style="width:56px;height:56px;margin-bottom:14px;">
    <h1 style="font-size:20px;margin:0 0 12px;">Ungültiger Abmeldelink</h1>
    <p style="font-size:14px;color:#cbd5e1;line-height:1.6;margin:0 0 22px;">Dieser Abmeldelink ist ungültig oder unvollständig. Du kannst deine E-Mail-Einstellungen jederzeit direkt in deinem Profil anpassen.</p>
    <a href="https://www.gigconnact.de/#/settings" style="display:inline-block;background:#7c3aed;color:#fff;text-decoration:none;padding:12px 22px;border-radius:10px;font-weight:700;font-size:14px;">Zu den E-Mail-Einstellungen</a>
  </div>
</body></html>`);
            }

            const db = admin.firestore();
            const nowIso = new Date().toISOString();
            const currentPrefs = await getEmailPreferencesForAddress(email);
            const nextPrefs = {
                matches: currentPrefs.matches !== false,
                marketing: currentPrefs.marketing !== false,
                reminders: currentPrefs.reminders !== false
            };

            const isResubscribe = action === 'resubscribe';
            if (category === 'all') {
                nextPrefs.matches = isResubscribe;
                nextPrefs.marketing = isResubscribe;
                nextPrefs.reminders = isResubscribe;
            } else {
                nextPrefs[category] = isResubscribe;
            }

            const unsubscribedAll = !nextPrefs.matches && !nextPrefs.marketing && !nextPrefs.reminders;

            // 1. Zentrales Opt-out-Dokument nach E-Mail-Adresse aktualisieren
            await db.collection('emailUnsubscribes').doc(email).set({
                email,
                matches: nextPrefs.matches,
                marketing: nextPrefs.marketing,
                reminders: nextPrefs.reminders,
                unsubscribedAll,
                updatedAt: nowIso
            }, { merge: true });

            // 2. Falls ein Benutzerkonto existiert, auch dort synchronisieren
            try {
                const userSnap = await db.collection('users').where('email', '==', email).get();
                const batch = db.batch();
                userSnap.forEach((uDoc) => {
                    batch.set(uDoc.ref, {
                        emailPreferences: nextPrefs,
                        unsubscribed: unsubscribedAll,
                        emailPreferencesUpdatedAt: nowIso
                    }, { merge: true });
                });
                if (!userSnap.empty) {
                    await batch.commit();
                }
            } catch (syncErr) {
                console.warn('[unsubscribeEmailHttp] User doc sync warning:', syncErr.message);
            }

            console.log(`[unsubscribeEmailHttp] ${isResubscribe ? 'Resubscribed' : 'Unsubscribed'} ${email} (cat=${category}) ->`, JSON.stringify(nextPrefs));

            // RFC 8058 One-Click POST-Anfrage von E-Mail-Clients (Gmail, Apple Mail, Yahoo)
            if (req.method === 'POST') {
                return res.status(200).send('OK');
            }

            const catLabel = getCategoryLabelGerman(category);
            const allUnsubUrl = buildUnsubscribeUrl(email, 'all');
            const undoUrl = `${buildUnsubscribeUrl(email, category)}&action=${isResubscribe ? 'unsubscribe' : 'resubscribe'}`;

            return res.status(200).send(`<!DOCTYPE html>
<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>E-Mail-Einstellungen aktualisiert – GigConnAct</title></head>
<body style="font-family:Arial,sans-serif;background:#0f172a;color:#f8fafc;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px;">
  <div style="max-width:500px;width:100%;background:#1e293b;border:1px solid #334155;border-radius:16px;padding:32px;text-align:center;box-shadow:0 20px 50px rgba(0,0,0,0.45);">
    <img src="https://gigconnact.de/discoball.png" alt="GigConnAct" style="width:60px;height:60px;margin-bottom:14px;">
    <h1 style="font-size:22px;margin:0 0 12px;color:#ffffff;">${isResubscribe ? 'E-Mails wieder aktiviert' : 'Erfolgreich abgemeldet'}</h1>
    <p style="font-size:14.5px;color:#cbd5e1;line-height:1.65;margin:0 0 16px;">
      ${isResubscribe
        ? `Du erhältst ab sofort wieder <strong>${escapeHtml(catLabel)}</strong> an <strong>${escapeHtml(email)}</strong>.`
        : `Die E-Mail-Adresse <strong>${escapeHtml(email)}</strong> wurde erfolgreich von <strong>${escapeHtml(catLabel)}</strong> abgemeldet.`
      }
    </p>
    <p style="font-size:12.5px;color:#94a3b8;line-height:1.55;margin:0 0 24px;">
      Hinweis: Wichtige System-, Login-, Buchungs- und Zahlungsmails bleiben weiterhin aktiv, damit dein Konto und laufende Kontaktvermittlungen zuverlässig funktionieren.
    </p>
    <div style="display:flex;flex-direction:column;gap:10px;align-items:center;">
      <a href="https://www.gigconnact.de/#/settings" style="display:inline-block;width:100%;max-width:300px;box-sizing:border-box;background:linear-gradient(135deg,#7c3aed 0%,#6d28d9 100%);color:#fff;text-decoration:none;padding:12px 20px;border-radius:10px;font-weight:700;font-size:14px;">Alle E-Mail-Einstellungen verwalten</a>
      ${!isResubscribe && category !== 'all' ? `<a href="${allUnsubUrl}" style="display:inline-block;width:100%;max-width:300px;box-sizing:border-box;background:transparent;color:#cbd5e1;border:1px solid #475569;text-decoration:none;padding:10px 18px;border-radius:10px;font-weight:600;font-size:13px;">Alle optionalen E-Mails abbestellen</a>` : ''}
      <a href="${undoUrl}" style="font-size:12.5px;color:#a78bfa;text-decoration:underline;margin-top:6px;">${isResubscribe ? 'Doch wieder abmelden' : 'Versehentlich geklickt? Rückgängig machen'}</a>
    </div>
  </div>
</body></html>`);
        } catch (err) {
            console.error('[unsubscribeEmailHttp] Error:', err);
            return res.status(500).send('Interner Fehler bei der Abmeldung. Bitte schreibe an info@gigconnact.de.');
        }
    });

// ============================================================================
// DOUBLE-OPT-IN BESTÄTIGUNG: Erst nach Klick wird Konto & Profil/Event erstellt
// ============================================================================
exports.confirmOnboardingHttp = functions
    .region('europe-west3')
    .runWith({ secrets: ['STRIPE_SECRET_KEY', 'RESEND_API_KEY'] })
    .https.onRequest(async (req, res) => {
        const escapeHtml = (str) => String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');

        const renderPage = (title, msg, ctaUrl = 'https://gigconnact.de', ctaLabel = 'Zu GigConnAct') => `<!DOCTYPE html>
<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} – GigConnAct</title></head>
<body style="font-family:Arial,sans-serif;background:#0f172a;color:#f8fafc;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px;">
  <div style="max-width:500px;width:100%;background:#1e293b;border:1px solid #334155;border-radius:16px;padding:32px;text-align:center;box-shadow:0 20px 50px rgba(0,0,0,0.45);">
    <img src="https://gigconnact.de/discoball.png" alt="GigConnAct" style="width:60px;height:60px;margin-bottom:14px;">
    <h1 style="font-size:21px;margin:0 0 12px;color:#ffffff;">${escapeHtml(title)}</h1>
    <p style="font-size:14.5px;color:#cbd5e1;line-height:1.65;margin:0 0 24px;">${msg}</p>
    <a href="${escapeHtml(ctaUrl)}" style="display:inline-block;background:linear-gradient(135deg,#7c3aed 0%,#6d28d9 100%);color:#fff;text-decoration:none;padding:12px 24px;border-radius:10px;font-weight:700;font-size:14px;">${escapeHtml(ctaLabel)}</a>
  </div>
</body></html>`;

        try {
            const token = String(req.query.token || '').trim();
            if (!token || token.length < 16) {
                return res.status(400).send(renderPage('Ungültiger Bestätigungslink', 'Dieser Bestätigungslink ist ungültig oder unvollständig.'));
            }

            const db = admin.firestore();
            const docRef = db.collection('pendingEmailConfirmations').doc(token);

            const lockResult = await db.runTransaction(async (tx) => {
                const snap = await tx.get(docRef);
                if (!snap.exists) return { state: 'not_found' };
                const d = snap.data() || {};
                if (d.status === 'confirmed') return { state: 'already_confirmed', data: d };
                if (d.status === 'processing') return { state: 'processing', data: d };
                if (d.expiresAt && new Date(d.expiresAt).getTime() < Date.now()) {
                    return { state: 'expired', data: d };
                }
                tx.update(docRef, { status: 'processing', processingAt: new Date().toISOString() });
                return { state: 'ok', data: d };
            });

            if (lockResult.state === 'not_found') {
                return res.status(404).send(renderPage('Link nicht gefunden', 'Dieser Bestätigungslink existiert nicht oder wurde bereits entfernt.'));
            }
            if (lockResult.state === 'expired') {
                return res.status(410).send(renderPage('Link abgelaufen', 'Dieser Bestätigungslink ist leider abgelaufen. Bitte fülle das Formular auf GigConnAct einfach erneut aus.'));
            }
            if (lockResult.state === 'already_confirmed' || lockResult.state === 'processing') {
                const targetUrl = (lockResult.data && lockResult.data.redirectUrl) || 'https://gigconnact.de/#/vermittlungen';
                return res.status(200).send(renderPage('Bereits bestätigt ✅', 'Deine E-Mail-Adresse wurde bereits bestätigt und dein Eintrag ist veröffentlicht.', targetUrl, 'Weiter zu GigConnAct'));
            }

            const pending = lockResult.data;
            let result = null;
            try {
                if (pending.flowType === 'organizer_passwordless') {
                    result = await executeOrganizerEventPasswordlessCore(pending.payload, { markEmailVerified: true });
                } else if (pending.flowType === 'organizer_automatch') {
                    result = await executeAutoMatchEventRequestCore(pending.payload, { markEmailVerified: true });
                } else if (pending.flowType === 'musician_autopilot') {
                    result = await executeMusicianAutopilotWithProfileCore(pending.payload, { markEmailVerified: true });
                } else {
                    throw new Error('Unbekannter Bestätigungstyp.');
                }
            } catch (execErr) {
                await docRef.update({ status: 'pending', lastError: execErr.message || 'error' }).catch(() => {});
                throw execErr;
            }

            const cleanBaseUrl = sanitizeBaseUrl(pending.baseUrl);
            const roleParam = pending.flowType === 'musician_autopilot' ? 'musician' : 'organizer';
            const fallbackHash = pending.flowType === 'musician_autopilot' && result && result.isFreeAccount ? '#/events' : '#/vermittlungen';
            let redirectUrl = (result && result.url) ? result.url : `${cleanBaseUrl}/${fallbackHash}`;

            if (!result || !result.url) {
                try {
                    const magicLink = await admin.auth().generateSignInWithEmailLink(pending.email, {
                        url: `${cleanBaseUrl}/?email=${encodeURIComponent(pending.email)}&role=${roleParam}${fallbackHash}`,
                        handleCodeInApp: true
                    });
                    if (magicLink) redirectUrl = magicLink;
                } catch (mlErr) {
                    console.warn('[confirmOnboardingHttp] Could not generate direct magic link redirect:', mlErr.message);
                }
            }

            await docRef.update({
                status: 'confirmed',
                confirmedAt: new Date().toISOString(),
                redirectUrl: (result && result.url) ? result.url : `${cleanBaseUrl}/${fallbackHash}`
            });

            return res.redirect(302, redirectUrl);
        } catch (err) {
            console.error('[confirmOnboardingHttp] Error:', err);
            return res.status(500).send(renderPage('Fehler bei der Bestätigung', 'Es ist ein technischer Fehler aufgetreten. Bitte versuche es in Kürze erneut oder schreibe an info@gigconnact.de.'));
        }
    });

/**
 * Generates a direct GCS resumable upload session URL (with origin CORS & download token)
 * so browsers can stream large video/audio files directly via a single PUT without 256 KB SDK chunking.
 */
exports.getSignedMediaUploadUrl = functions
    .region('europe-west3')
    .runWith({ memory: '512MB', timeoutSeconds: 30 })
    .https.onCall(async (data, context) => {
        if (data && data.warmUp === true) {
            return { warmed: true };
        }
        const mediaType = data && data.mediaType === 'audio' ? 'audio' : 'video';
        const rawFileName = (data && data.fileName) ? String(data.fileName) : (mediaType === 'audio' ? 'audio.mp3' : 'video.mp4');
        const cleanFileName = rawFileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || (mediaType === 'audio' ? 'audio.mp3' : 'video.mp4');
        const fileSize = Number(data && data.fileSize) || 0;
        const maxBytes = mediaType === 'audio' ? 100 * 1024 * 1024 : 200 * 1024 * 1024;
        if (fileSize > maxBytes) {
            throw new functions.https.HttpsError('invalid-argument', `Datei zu groß (max. ${Math.round(maxBytes / (1024 * 1024))} MB).`);
        }

        const defaultContentType = mediaType === 'audio' ? 'audio/mpeg' : 'video/mp4';
        const rawContentType = (data && data.contentType) ? String(data.contentType).trim() : '';
        const safeContentType = (/^(video|audio)\/[a-zA-Z0-9.+-]+$/i.test(rawContentType)) ? rawContentType : defaultContentType;

        const reqOrigin = (data && data.origin)
            ? String(data.origin).trim()
            : (context.rawRequest && context.rawRequest.headers && context.rawRequest.headers.origin ? String(context.rawRequest.headers.origin).trim() : 'https://gigconnact.de');
        const safeOrigin = /^https?:\/\/[^/\s]+$/i.test(reqOrigin) ? reqOrigin : 'https://gigconnact.de';

        const uid = (context.auth && context.auth.uid) ? context.auth.uid : 'anonymous';
        const folder = mediaType === 'audio' ? 'audios' : 'videos';
        const randSuffix = crypto.randomBytes(4).toString('hex');
        const filePath = `${folder}/${uid}/${Date.now()}_${randSuffix}_${cleanFileName}`;
        const downloadToken = crypto.randomBytes(16).toString('hex');

        const bucket = admin.storage().bucket();
        const file = bucket.file(filePath);

        try {
            const [uploadUrl] = await file.createResumableUpload({
                origin: safeOrigin,
                metadata: {
                    contentType: safeContentType,
                    metadata: {
                        firebaseStorageDownloadTokens: downloadToken
                    }
                }
            });

            const downloadUrl = `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(filePath)}?alt=media&token=${downloadToken}`;
            return {
                uploadUrl,
                downloadUrl,
                filePath,
                contentType: safeContentType
            };
        } catch (err) {
            console.error('[getSignedMediaUploadUrl] Error:', err);
            throw new functions.https.HttpsError('internal', 'Upload-URL konnte nicht erstellt werden.');
        }
    });

exports.fetchImageAsDataUrl = functions
    .region('europe-west3')
    .runWith({ memory: '512MB', timeoutSeconds: 30 })
    .https.onCall(async (data) => {
        const rawUrl = data && data.imageUrl ? String(data.imageUrl).trim() : '';
        if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) {
            throw new functions.https.HttpsError('invalid-argument', 'Ungültige Bild-URL.');
        }

        try {
            // Fast path: Firebase Storage URL -> read directly from bucket (zero CORS issues)
            const fbMatch = rawUrl.match(/^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/([^/]+)\/o\/([^?]+)/i);
            if (fbMatch) {
                const bucketName = decodeURIComponent(fbMatch[1]);
                const filePath = decodeURIComponent(fbMatch[2]);
                const allowedBuckets = new Set([
                    'gigconnact.firebasestorage.app',
                    'gigconnact.appspot.com',
                    admin.storage().bucket().name
                ]);
                if (allowedBuckets.has(bucketName)) {
                    const file = admin.storage().bucket(bucketName).file(filePath);
                    const [meta] = await file.getMetadata().catch(() => [{}]);
                    const [buffer] = await file.download();
                    if (!buffer || buffer.length === 0) {
                        throw new Error('Leere Bilddatei.');
                    }
                    if (buffer.length > 15 * 1024 * 1024) {
                        throw new Error('Bilddatei zu groß.');
                    }
                    const ct = (meta && meta.contentType && meta.contentType.startsWith('image/'))
                        ? meta.contentType
                        : (filePath.toLowerCase().endsWith('.png') ? 'image/png' : (filePath.toLowerCase().endsWith('.webp') ? 'image/webp' : 'image/jpeg'));
                    return { dataUrl: `data:${ct};base64,${buffer.toString('base64')}` };
                }
            }

            // Fallback: fetch public HTTPS image server-side
            const resp = await fetch(rawUrl);
            if (!resp.ok) {
                throw new Error(`HTTP ${resp.status}`);
            }
            const ct = String(resp.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
            if (!ct.startsWith('image/')) {
                throw new Error('URL liefert kein Bild.');
            }
            const arrayBuf = await resp.arrayBuffer();
            const buffer = Buffer.from(arrayBuf);
            if (buffer.length > 15 * 1024 * 1024) {
                throw new Error('Bilddatei zu groß.');
            }
            return { dataUrl: `data:${ct};base64,${buffer.toString('base64')}` };
        } catch (err) {
            console.error('[fetchImageAsDataUrl] Error:', err);
            throw new functions.https.HttpsError('internal', err.message || 'Bild konnte nicht geladen werden.');
        }
    });

// ============================================================================
// RBAC HELPER: E-Mail-Rollenprüfung ohne öffentliche Freigabe der users-Collection
// ============================================================================
exports.checkAccountEmail = functions
    .region('europe-west3')
    .https.onCall(async (data) => {
        const rawEmail = String((data && data.email) || '').trim();
        const emailLower = rawEmail.toLowerCase();
        if (!emailLower || !emailLower.includes('@')) {
            return { exists: false, role: null };
        }
        try {
            const db = admin.firestore();
            let snap = await db.collection('users').where('email', '==', emailLower).limit(1).get();
            if (snap.empty && rawEmail !== emailLower) {
                snap = await db.collection('users').where('email', '==', rawEmail).limit(1).get();
            }
            if (!snap.empty) {
                const u = snap.docs[0].data() || {};
                return { exists: true, role: u.role || null };
            }
            return { exists: false, role: null };
        } catch (err) {
            console.warn('[checkAccountEmail] Warning:', err.message);
            return { exists: false, role: null };
        }
    });

// ============================================================================
// DSGVO AUTO-CLEANUP: Löscht abgelaufene pendingRegistrations (> 48 Stunden)
// ============================================================================
exports.dailyDsgvoCleanupCheck = functions
    .region('europe-west3')
    .pubsub.schedule('0 3 * * *')
    .timeZone('Europe/Berlin')
    .onRun(async () => {
        const db = admin.firestore();
        const cutoffMs = Date.now() - 48 * 60 * 60 * 1000;
        let deletedPending = 0;
        try {
            const pendingSnap = await db.collection('pendingRegistrations').get();
            for (const doc of pendingSnap.docs) {
                const d = doc.data() || {};
                const tsRaw = d.updatedAt || d.createdAt || d.timestamp || null;
                let tsMs = 0;
                if (tsRaw && typeof tsRaw.toMillis === 'function') {
                    tsMs = tsRaw.toMillis();
                } else if (tsRaw) {
                    tsMs = new Date(tsRaw).getTime() || 0;
                } else if (doc.createTime && typeof doc.createTime.toMillis === 'function') {
                    tsMs = doc.createTime.toMillis();
                }
                if (tsMs > 0 && tsMs < cutoffMs) {
                    await doc.ref.delete().catch(() => {});
                    deletedPending++;
                }
            }
            console.log(`[dailyDsgvoCleanupCheck] Gelöschte pendingRegistrations (>48h): ${deletedPending}`);

            // Zusätzlich: Sicherstellen, dass keine privaten Kontaktfelder in öffentlichen events/musicians verbleiben
            let sanitizedEvents = 0;
            let sanitizedMusicians = 0;
            const [evtSnap, musSnap] = await Promise.all([
                db.collection('events').get(),
                db.collection('musicians').get()
            ]);
            for (const doc of evtSnap.docs) {
                if (await sanitizeAndMovePrivateContacts(db, 'events', doc.id, doc.data())) {
                    sanitizedEvents++;
                }
            }
            for (const doc of musSnap.docs) {
                if (await sanitizeAndMovePrivateContacts(db, 'musicians', doc.id, doc.data())) {
                    sanitizedMusicians++;
                }
            }
            console.log(`[dailyDsgvoCleanupCheck] Ausgelagerte private Kontaktdaten: ${sanitizedEvents} Events, ${sanitizedMusicians} Musiker.`);
        } catch (err) {
            console.error('[dailyDsgvoCleanupCheck] Error:', err);
        }
        return null;
    });

exports.migratePrivateContactsNow = functions
    .region('europe-west3')
    .https.onCall(async (data, context) => {
        if (!context.auth || !isAdminEmail(context.auth.token && context.auth.token.email)) {
            throw new functions.https.HttpsError('permission-denied', 'Nur Admins dürfen diese Migration starten.');
        }
        const db = admin.firestore();
        let sanitizedEvents = 0;
        let sanitizedMusicians = 0;
        const [evtSnap, musSnap] = await Promise.all([
            db.collection('events').get(),
            db.collection('musicians').get()
        ]);
        for (const doc of evtSnap.docs) {
            if (await sanitizeAndMovePrivateContacts(db, 'events', doc.id, doc.data())) {
                sanitizedEvents++;
            }
        }
        for (const doc of musSnap.docs) {
            if (await sanitizeAndMovePrivateContacts(db, 'musicians', doc.id, doc.data())) {
                sanitizedMusicians++;
            }
        }
        return { success: true, sanitizedEvents, sanitizedMusicians };
    });

// ============================================================================
// FINANZEN: AUTOMATISCHES STRIPE-TRACKING (EINNAHMEN, GEBÜHREN, REFUNDS) & SYNC
// ============================================================================

function toFinanceDateStr(dateInput) {
    const d = dateInput ? new Date(dateInput) : new Date();
    if (Number.isNaN(d.getTime())) return new Date().toISOString().slice(0, 10);
    // Europe/Berlin Kalenderdatum (YYYY-MM-DD)
    try {
        const parts = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Europe/Berlin',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit'
        }).formatToParts(d);
        const y = parts.find(p => p.type === 'year')?.value;
        const m = parts.find(p => p.type === 'month')?.value;
        const day = parts.find(p => p.type === 'day')?.value;
        if (y && m && day) return `${y}-${m}-${day}`;
    } catch (_) {}
    return d.toISOString().slice(0, 10);
}

async function recordStripeIncomeAndFee(db, opts) {
    const {
        paymentIntentId = null,
        sessionId = null,
        chargeId = null,
        amountCents = 0,
        category = 'sonstige_einnahme',
        description = 'Stripe-Einnahme',
        dateIso = new Date().toISOString(),
        relatedId = null,
        stripeFeeCents: explicitFeeCents = null,
        stripeInstance = null
    } = opts || {};

    const cleanAmount = Math.round(Number(amountCents) || 0);
    if (cleanAmount <= 0) return;

    const keyId = paymentIntentId || chargeId || sessionId;
    if (!keyId) return;

    const dateStr = toFinanceDateStr(dateIso);
    const monthKey = dateStr.slice(0, 7);
    const nowIso = new Date().toISOString();

    let feeCents = explicitFeeCents !== null && explicitFeeCents !== undefined
        ? Math.round(Number(explicitFeeCents) || 0)
        : null;

    // Falls Gebühr nicht direkt mitgegeben wurde, über Stripe BalanceTransaction abrufen
    if (feeCents === null && paymentIntentId) {
        try {
            let stripe = stripeInstance;
            if (!stripe) {
                const stripeKey = (process.env.STRIPE_SECRET_KEY || '').trim();
                if (stripeKey) stripe = require('stripe')(stripeKey);
            }
            if (stripe) {
                const pi = await stripe.paymentIntents.retrieve(paymentIntentId, {
                    expand: ['latest_charge.balance_transaction']
                });
                const bt = pi && pi.latest_charge && typeof pi.latest_charge === 'object'
                    ? pi.latest_charge.balance_transaction
                    : null;
                if (bt && typeof bt === 'object' && typeof bt.fee === 'number' && bt.fee > 0) {
                    feeCents = Math.round(bt.fee);
                }
            }
        } catch (feeErr) {
            console.warn('[recordStripeIncomeAndFee] Could not retrieve Stripe fee (non-fatal):', feeErr.message);
        }
    }

    const incomeDocId = `stripe_inc_${keyId}`;
    await db.collection('financeTransactions').doc(incomeDocId).set({
        type: 'income',
        source: 'stripe_auto',
        category: category,
        amountCents: cleanAmount,
        amountEur: Number((cleanAmount / 100).toFixed(2)),
        currency: 'eur',
        date: dateStr,
        monthKey: monthKey,
        description: String(description || 'Stripe-Einnahme').slice(0, 240),
        stripePaymentIntentId: paymentIntentId || null,
        stripeSessionId: sessionId || null,
        stripeChargeId: chargeId || null,
        stripeFeeCents: feeCents || 0,
        relatedId: relatedId || null,
        createdAt: dateIso || nowIso,
        updatedAt: nowIso
    }, { merge: true });

    if (feeCents && feeCents > 0) {
        const feeDocId = `stripe_fee_${keyId}`;
        await db.collection('financeTransactions').doc(feeDocId).set({
            type: 'expense',
            source: 'stripe_auto',
            category: 'stripe_fees',
            amountCents: feeCents,
            amountEur: Number((feeCents / 100).toFixed(2)),
            currency: 'eur',
            date: dateStr,
            monthKey: monthKey,
            description: `Stripe-Gebühr (${String(description || 'Zahlung').slice(0, 140)})`,
            stripePaymentIntentId: paymentIntentId || null,
            stripeChargeId: chargeId || null,
            relatedId: relatedId || null,
            createdAt: dateIso || nowIso,
            updatedAt: nowIso
        }, { merge: true });
    }
}

async function recordStripeRefundTransaction(db, opts) {
    const {
        refundId = null,
        paymentIntentId = null,
        chargeId = null,
        amountCents = 0,
        description = 'Stripe-Rückerstattung',
        dateIso = new Date().toISOString(),
        relatedId = null
    } = opts || {};

    const cleanAmount = Math.round(Number(amountCents) || 0);
    if (!refundId || cleanAmount <= 0) return;

    const dateStr = toFinanceDateStr(dateIso);
    const monthKey = dateStr.slice(0, 7);
    const nowIso = new Date().toISOString();

    await db.collection('financeTransactions').doc(`stripe_ref_${refundId}`).set({
        type: 'expense',
        source: 'stripe_auto',
        category: 'refund_auto',
        amountCents: cleanAmount,
        amountEur: Number((cleanAmount / 100).toFixed(2)),
        currency: 'eur',
        date: dateStr,
        monthKey: monthKey,
        description: String(description || 'Stripe-Rückerstattung').slice(0, 240),
        stripeRefundId: refundId,
        stripePaymentIntentId: paymentIntentId || null,
        stripeChargeId: chargeId || null,
        relatedId: relatedId || null,
        createdAt: dateIso || nowIso,
        updatedAt: nowIso
    }, { merge: true });
}

exports.syncStripeFinances = functions
    .region('europe-west3')
    .runWith({ secrets: ['STRIPE_SECRET_KEY'], timeoutSeconds: 120, memory: '512MB' })
    .https.onCall(async (data, context) => {
        if (!context.auth || !isAdminEmail(context.auth.token && context.auth.token.email)) {
            throw new functions.https.HttpsError('permission-denied', 'Nur Admins dürfen Stripe-Finanzen synchronisieren.');
        }

        const stripeKey = (process.env.STRIPE_SECRET_KEY || '').trim();
        if (!stripeKey) {
            throw new functions.https.HttpsError('failed-precondition', 'STRIPE_SECRET_KEY ist nicht konfiguriert.');
        }

        const Stripe = require('stripe');
        const stripe = Stripe(stripeKey);
        const db = admin.firestore();

        const monthsBack = Math.max(1, Math.min(36, Number(data && data.monthsBack) || 24));
        const sinceDate = new Date();
        sinceDate.setMonth(sinceDate.getMonth() - monthsBack);
        const sinceUnix = Math.floor(sinceDate.getTime() / 1000);

        let syncedIncomes = 0;
        let syncedFees = 0;
        let syncedRefunds = 0;

        try {
            // 1. Alle bezahlten Charges inkl. BalanceTransaction (für exakte Stripe-Gebühren) laden
            let startingAfter = undefined;
            let pageGuard = 0;
            while (pageGuard < 20) {
                pageGuard++;
                const chargesRes = await stripe.charges.list({
                    limit: 100,
                    created: { gte: sinceUnix },
                    expand: ['data.balance_transaction'],
                    ...(startingAfter ? { starting_after: startingAfter } : {})
                });

                const list = (chargesRes && Array.isArray(chargesRes.data)) ? chargesRes.data : [];
                for (const ch of list) {
                    if (!ch || !ch.paid || ch.status !== 'succeeded' || !ch.amount) continue;

                    const descLower = String(ch.description || '').toLowerCase();
                    const metaType = String((ch.metadata && ch.metadata.type) || '').toLowerCase();
                    let category = 'sonstige_einnahme';
                    let niceDesc = ch.description || '';

                    if (
                        metaType === 'musician_autopilot' ||
                        descLower.includes('paket') ||
                        descLower.includes('vermittlungsservice') ||
                        descLower.includes('autopilot') ||
                        [1799, 2999, 4999].includes(ch.amount)
                    ) {
                        category = 'vermittlungsservice';
                        if (!niceDesc) {
                            const pkgLabel = ch.amount === 1799 ? 'Paket S' : (ch.amount === 2999 ? 'Paket M' : (ch.amount === 4999 ? 'Paket L' : 'Paket'));
                            niceDesc = `Vermittlungsservice ${pkgLabel}`;
                        }
                    } else if (
                        (ch.metadata && ch.metadata.mediationId) ||
                        descLower.includes('kontaktfreischaltung') ||
                        descLower.includes('kontaktvermittlungsgeb') ||
                        [499, 699].includes(ch.amount)
                    ) {
                        category = 'einzelfreischaltung';
                        if (!niceDesc) niceDesc = 'Einzelfreischaltung Kontaktdaten';
                    } else if (!niceDesc) {
                        niceDesc = 'Stripe-Zahlung';
                    }

                    const customerEmail = (ch.billing_details && ch.billing_details.email) || ch.receipt_email || '';
                    if (customerEmail && !niceDesc.includes(customerEmail)) {
                        niceDesc = `${niceDesc} (${customerEmail})`;
                    }

                    const bt = (ch.balance_transaction && typeof ch.balance_transaction === 'object')
                        ? ch.balance_transaction
                        : null;
                    const feeCents = (bt && typeof bt.fee === 'number' && bt.fee > 0) ? Math.round(bt.fee) : 0;

                    await recordStripeIncomeAndFee(db, {
                        paymentIntentId: typeof ch.payment_intent === 'string' ? ch.payment_intent : null,
                        chargeId: ch.id,
                        amountCents: ch.amount,
                        category: category,
                        description: niceDesc,
                        dateIso: ch.created ? new Date(ch.created * 1000).toISOString() : new Date().toISOString(),
                        stripeFeeCents: feeCents,
                        stripeInstance: stripe
                    });
                    syncedIncomes++;
                    if (feeCents > 0) syncedFees++;
                }

                if (!chargesRes.has_more || list.length === 0) break;
                startingAfter = list[list.length - 1].id;
            }

            // 2. Alle erfolgreichen Rückerstattungen (Refunds) laden
            let refAfter = undefined;
            let refPageGuard = 0;
            while (refPageGuard < 20) {
                refPageGuard++;
                const refundsRes = await stripe.refunds.list({
                    limit: 100,
                    created: { gte: sinceUnix },
                    ...(refAfter ? { starting_after: refAfter } : {})
                });
                const rList = (refundsRes && Array.isArray(refundsRes.data)) ? refundsRes.data : [];
                for (const ref of rList) {
                    if (!ref || !ref.id || !ref.amount || ref.status === 'failed' || ref.status === 'canceled') continue;
                    await recordStripeRefundTransaction(db, {
                        refundId: ref.id,
                        paymentIntentId: typeof ref.payment_intent === 'string' ? ref.payment_intent : null,
                        chargeId: typeof ref.charge === 'string' ? ref.charge : null,
                        amountCents: ref.amount,
                        description: `Stripe-Rückerstattung${ref.reason ? ` (${ref.reason})` : ''}`,
                        dateIso: ref.created ? new Date(ref.created * 1000).toISOString() : new Date().toISOString()
                    });
                    syncedRefunds++;
                }
                if (!refundsRes.has_more || rList.length === 0) break;
                refAfter = rList[rList.length - 1].id;
            }

            return {
                success: true,
                syncedIncomes,
                syncedFees,
                syncedRefunds
            };
        } catch (err) {
            console.error('[syncStripeFinances] Error:', err);
            throw new functions.https.HttpsError('internal', err.message || 'Fehler beim Synchronisieren mit Stripe.');
        }
    });








