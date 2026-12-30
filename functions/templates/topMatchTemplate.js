/**
 * Template für die täglichen Top-Matches (Ultra-Kompakt im Listen-Stil)
 */
module.exports = function getTopMatchEmailHtml({ userName, role, profileName, matches, profileId, unsubscribeUrl, unsubscribeAllUrl }) {
    const isOrganizer = role === 'organizer';
    const themeColor = isOrganizer ? '#2563eb' : '#7c3aed';
    const marketLabel = isOrganizer ? 'Zum Act-Markt' : 'Zum Gig-Markt';
    const marketUrl = isOrganizer
        ? `https://gigconnact.de/#/musicians${profileId ? `?eventId=${encodeURIComponent(profileId)}` : ''}`
        : `https://gigconnact.de/#/events${profileId ? `?musicianId=${encodeURIComponent(profileId)}` : ''}`;

    // Helper to clean Base64 images to avoid bloating email size (Gmail cuts off above 102KB)
    const cleanPhotoUrl = (url) => {
        if (!url || typeof url !== 'string') return 'https://gigconnact.de/discoball.png';
        if (url.startsWith('data:image/')) {
            return 'https://gigconnact.de/discoball.png';
        }
        return url;
    };

    const safeMatches = Array.isArray(matches) ? matches : [];

    const rowsHtml = safeMatches.map((m, idx) => {
        const title = m.title || m.name || 'Unbekannt';
        const isLast = idx === safeMatches.length - 1;
        const borderBottom = isLast ? 'none' : '1px solid #f1f5f9';

        // Resolve card thumbnail and clean Base64 data URLs
        const rawPhotoUrl = isOrganizer
            ? (m.profilePic || (m.photos && m.photos.length > 0 ? m.photos[0] : null) || m.image || 'https://gigconnact.de/discoball.png')
            : ((m.photos && m.photos.length > 0 ? m.photos[0] : null) || m.image || 'https://gigconnact.de/discoball.png');
        const photoUrl = cleanPhotoUrl(rawPhotoUrl);

        // Basic info only (Ort + 2 Kerninfos)
        const loc = m.location || 'Deutschlandweit';

        let metaLine = '';
        if (isOrganizer) {
            const musType = m.type || m.category || (Array.isArray(m.musicianTypes) && m.musicianTypes.length > 0 ? m.musicianTypes[0] : 'Live-Musik');
            const genresShort = Array.isArray(m.genres) && m.genres.length > 0
                ? m.genres.slice(0, 2).join(', ')
                : 'Live-Musik';
            metaLine = `${loc} &middot; ${musType} &middot; ${genresShort}`;
        } else {
            let dateStr = m.date || 'Termin nach Absprache';
            if (Array.isArray(m.dates) && m.dates.length > 0) {
                dateStr = m.dates[0];
            }
            const eventType = m.type || m.eventType || 'Event';
            metaLine = `${loc} &middot; ${dateStr} &middot; ${eventType}`;
        }

        const itemUrl = `https://gigconnact.de/#/${isOrganizer ? 'musicians' : 'events'}?id=${encodeURIComponent(m.id)}${isOrganizer ? (profileId ? `&eventId=${encodeURIComponent(profileId)}` : '') : (profileId ? `&musicianId=${encodeURIComponent(profileId)}` : '')}`;

        return `
            <tr>
                <td style="padding: 14px 16px; border-bottom: ${borderBottom}; vertical-align: middle;">
                    <table role="presentation" style="width: 100%; border-collapse: collapse;">
                        <tr>
                            <!-- Thumbnail -->
                            <td style="width: 56px; vertical-align: middle; padding-right: 12px;">
                                <a href="${itemUrl}" style="text-decoration: none; display: block;">
                                    <img src="${photoUrl}" alt="${title}" width="48" height="48" style="width: 48px; height: 48px; border-radius: 10px; object-fit: cover; display: block; border: 1px solid #e2e8f0; background-color: #0f172a;">
                                </a>
                            </td>
                            <!-- Title, Score & 1-line basic meta -->
                            <td style="vertical-align: middle; padding-right: 10px; font-family: Arial, sans-serif;">
                                <div style="margin: 0 0 4px 0; line-height: 1.3;">
                                    <a href="${itemUrl}" style="font-size: 14.5px; font-weight: 800; color: #0f172a; text-decoration: none;">${title}</a>
                                    ${m.matchScore !== undefined && m.matchScore !== null ? `<span style="display: inline-block; margin-left: 6px; background: #dcfce7; color: #15803d; padding: 2px 7px; border-radius: 999px; font-size: 11px; font-weight: 700; vertical-align: middle; white-space: nowrap;">${m.matchScore}%</span>` : ''}
                                </div>
                                <div style="font-size: 12px; color: #64748b; line-height: 1.4;">
                                    ${metaLine}
                                </div>
                            </td>
                            <!-- Compact CTA -->
                            <td style="width: 96px; text-align: right; vertical-align: middle;">
                                <a href="${itemUrl}" style="display: inline-block; background: ${themeColor}; color: #ffffff; padding: 8px 12px; border-radius: 8px; font-size: 12px; font-weight: 700; text-decoration: none; white-space: nowrap; font-family: Arial, sans-serif;">
                                    Ansehen &rarr;
                                </a>
                            </td>
                        </tr>
                    </table>
                </td>
            </tr>
        `;
    }).join('');

    const count = safeMatches.length;
    const pName = profileName || (isOrganizer ? 'dein Event' : 'dein Profil');
    const headingText = count === 1
        ? (isOrganizer ? '1 neues Top-Ergebnis für dein Event!' : '1 neues Top-Ergebnis für dich!')
        : (isOrganizer ? `${count} neue Top-Ergebnisse für dein Event!` : `${count} neue Top-Ergebnisse für dich!`);
    const subHeadingText = isOrganizer
        ? `Hallo <strong>${userName}</strong>, für dein Event <strong>„${pName}“</strong> gibt es heute neue passende Musiker-Profile:`
        : `Hallo <strong>${userName}</strong>, für dein Profil <strong>„${pName}“</strong> gibt es heute neue passende Events:`;
    const teaserNote = isOrganizer
        ? 'Gage, Hörproben, Videos, Technik &amp; Bio findest du direkt auf GigConnAct.'
        : 'Gage, Spielzeit, Technik &amp; Beschreibung findest du direkt auf GigConnAct.';

    return `
        <div style="font-family: Arial, sans-serif; padding: 24px 16px; color: #1e293b; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 16px; background: #f8fafc;">
            <!-- Brand Logo Header -->
            <div style="text-align: center; margin-bottom: 14px;">
                <img src="https://gigconnact.de/discoball.png" alt="GigConnAct Logo" width="52" height="52" style="width: 52px; height: 52px; object-fit: contain; display: inline-block;">
            </div>

            <h2 style="color: ${themeColor}; margin: 0 0 10px 0; font-size: 20px; text-align: center; font-weight: 800; line-height: 1.3;">${headingText}</h2>

            <p style="font-size: 14px; line-height: 1.5; color: #334155; text-align: center; margin: 0 0 20px 0;">
                ${subHeadingText}
            </p>

            <!-- Compact List Container -->
            <table role="presentation" style="width: 100%; border-collapse: separate; border-spacing: 0; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 14px; overflow: hidden;">
                ${rowsHtml}
            </table>

            <!-- Teaser Note -->
            <p style="font-size: 12.5px; color: #64748b; text-align: center; margin: 16px 0 14px 0; line-height: 1.5;">
                ${teaserNote}
            </p>

            <!-- Bottom Market CTA -->
            <div style="text-align: center;">
                <a href="${marketUrl}" style="display: block; background: #0f172a; color: #ffffff; padding: 12px 20px; text-decoration: none; border-radius: 10px; font-weight: 700; font-size: 14px; font-family: Arial, sans-serif;">
                    ${marketLabel}
                </a>
            </div>

            <hr style="border: 0; border-top: 1px solid #e2e8f0; margin: 22px 0 14px 0;">
            <p style="font-size: 12px; color: #94a3b8; text-align: center; margin: 0;">GigConnAct &middot; Deine Kontakte für Live-Musik und Events</p>
            <p data-gigconnact-unsub="true" style="font-size: 11px; color: #94a3b8; text-align: center; margin-top: 8px; font-family: Arial, sans-serif; line-height: 1.6;">
                Du möchtest diese täglichen Updates nicht mehr erhalten?
                <a href="${unsubscribeUrl || 'https://gigconnact.de/#/settings'}" style="color: ${themeColor}; text-decoration: underline;">Mit 1 Klick abbestellen</a>
                ${unsubscribeAllUrl ? `&nbsp;&middot;&nbsp;<a href="${unsubscribeAllUrl}" style="color: #64748b; text-decoration: underline;">Alle optionalen Mails abbestellen</a>` : ''}
                &nbsp;&middot;&nbsp;
                <a href="https://www.gigconnact.de/#/settings" style="color: #64748b; text-decoration: underline;">E-Mail-Einstellungen</a>
            </p>
        </div>
    `;
};
