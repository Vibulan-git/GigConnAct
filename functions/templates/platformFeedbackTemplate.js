/**
 * Template für die automatischen Plattform-Feedback-Mails nach Registrierung
 * Stufen: 1 Woche (1w), 4 Wochen (4w), 3 Monate (3m), 6 Monate (6m), 12 Monate (12m)
 */
const STAGE_COPY = {
    '1w': {
        label: '1 Woche',
        heading: '1 Woche GigConnAct – Wie war Dein Start? ⭐',
        intro: 'Du bist nun seit <strong>1 Woche</strong> Teil der GigConnAct-Community! Wie war Dein erster Eindruck – hast Du Dich gut zurechtgefunden oder fehlt Dir noch etwas?'
    },
    '4w': {
        label: '4 Wochen',
        heading: '4 Wochen GigConnAct – Wie läuft es bisher? ⭐',
        intro: 'Du bist nun seit <strong>4 Wochen</strong> bei GigConnAct dabei! Wie läuft es bisher für Dich – konntest Du schon erste spannende Kontakte entdecken?'
    },
    '3m': {
        label: '3 Monate',
        heading: '3 Monate GigConnAct – Wie gefällt es Dir? ⭐',
        intro: 'Du bist nun schon seit <strong>3 Monaten</strong> Teil der GigConnAct-Community! Wir hoffen, Du konntest bereits wertvolle Kontakte knüpfen und tolle Gigs erleben.'
    },
    '6m': {
        label: '6 Monate',
        heading: '6 Monate GigConnAct – Wie gefällt es Dir? ⭐',
        intro: 'Du bist nun schon seit <strong>6 Monaten</strong> bei GigConnAct! Was gefällt Dir besonders gut – und was können wir für Dich noch besser machen?'
    },
    '12m': {
        label: '12 Monate',
        heading: '1 Jahr GigConnAct – Dein Feedback zählt! ⭐',
        intro: 'Du bist nun schon seit <strong>12 Monaten</strong> Teil der GigConnAct-Community! Vielen Dank, dass Du dabei bist – wie bewertest Du Dein bisheriges Jahr mit uns?'
    }
};

module.exports = function getPlatformFeedbackEmailHtml({
    recipientName,
    role,
    userId,
    stage = '3m',
    baseUrl = 'https://gigconnact.de'
}) {
    const isOrganizer = role === 'organizer';
    const brandColor = isOrganizer ? '#2563eb' : '#7c3aed';
    const cleanRecipient = recipientName && recipientName.trim() ? recipientName.trim() : 'Hallo';
    const copy = STAGE_COPY[stage] || STAGE_COPY['3m'];

    // Build 5 star rating links (with stage)
    const starsHtml = [1, 2, 3, 4, 5].map(stars => {
        const link = `${baseUrl}/#/feedback?type=platform&userId=${encodeURIComponent(userId)}&role=${encodeURIComponent(role)}&stage=${encodeURIComponent(stage)}&stars=${stars}`;
        return `
            <a href="${link}" style="text-decoration: none; display: inline-block; margin: 0 4px; padding: 10px 14px; background: #fef3c7; border: 1.5px solid #f59e0b; border-radius: 12px; font-size: 1.4rem; color: #d97706; transition: transform 0.2s;" title="${stars} von 5 Sternen">
                ★ <span style="font-size: 0.95rem; font-weight: 800; color: #b45309;">${stars}</span>
            </a>
        `;
    }).join('');

    return `
        <div style="font-family: Arial, Helvetica, sans-serif; padding: 24px; color: #1e293b; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 16px; background: #f8fafc; line-height: 1.5;">
            <!-- Brand Logo Header -->
            <div style="text-align: center; margin-bottom: 24px;">
                <img src="https://gigconnact.de/discoball.png" alt="GigConnAct Logo" style="width: 70px; height: 70px; object-fit: contain;">
            </div>

            <!-- Main Heading Card -->
            <div style="background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 24px; margin-bottom: 24px; box-shadow: 0 2px 8px rgba(0,0,0,0.04);">
                <h2 style="color: ${brandColor}; margin-top: 0; font-size: 1.35rem; text-align: center; font-weight: 800; line-height: 1.35;">
                    ${copy.heading}
                </h2>

                <p style="font-size: 1rem; color: #334155; margin-top: 16px;">
                    Hallo ${cleanRecipient},
                </p>

                <p style="font-size: 1rem; color: #334155; line-height: 1.6;">
                    ${copy.intro}
                </p>

                <p style="font-size: 0.98rem; color: #475569; line-height: 1.6;">
                    Uns liegt Deine Zufriedenheit sehr am Herzen. Wie bewertest Du Deine bisherige Erfahrung mit GigConnAct?
                </p>

                <!-- Interactive Star Rating Container -->
                <div style="background: #fafafa; border: 1px solid #f1f5f9; border-radius: 14px; padding: 20px 16px; margin: 24px 0; text-align: center;">
                    <p style="font-weight: 800; font-size: 0.95rem; color: #334155; margin-top: 0; margin-bottom: 14px;">
                        Klicke auf Deine Sterne-Bewertung:
                    </p>
                    <div style="display: flex; justify-content: center; align-items: center; flex-wrap: wrap; gap: 8px;">
                        ${starsHtml}
                    </div>
                    <div style="display: flex; justify-content: space-between; font-size: 0.75rem; color: #94a3b8; max-width: 320px; margin: 10px auto 0;">
                        <span>1 = Unzufrieden</span>
                        <span>5 = Absolut begeistert</span>
                    </div>
                </div>

                <!-- Direct Reply or Postbox Info -->
                <div style="background: #f5f3ff; border: 1px solid #ddd6fe; border-radius: 12px; padding: 14px 16px; margin: 18px 0 6px; text-align: center;">
                    <p style="margin: 0 0 10px; font-size: 0.9rem; color: #334155; line-height: 1.5;">
                        <strong>Du möchtest uns direkt schreiben?</strong><br>
                        Antworte einfach direkt auf diese E-Mail oder schreibe uns in Deinem GigConnAct-Postfach – wir lesen jede Nachricht persönlich!
                    </p>
                    <a href="${baseUrl}/#/postbox" style="display: inline-block; padding: 9px 18px; border-radius: 999px; background: ${brandColor}; color: #ffffff; text-decoration: none; font-weight: 700; font-size: 0.86rem;">
                        Im GigConnAct-Postfach antworten
                    </a>
                </div>

                <p style="font-size: 0.88rem; color: #64748b; text-align: center; margin: 16px 0 0;">
                    Vielen Dank für Dein Feedback – es hilft uns, GigConnAct jeden Tag noch besser zu machen!
                </p>
            </div>

            <hr style="border: 0; border-top: 1px solid #e2e8f0; margin-top: 24px; margin-bottom: 14px;">
            <p style="font-size: 0.78rem; color: #94a3b8; text-align: center; margin: 0;">
                GigConnAct<br>Deine Kontakte für Live-Musik und Events &bull; <a href="https://gigconnact.de" style="color: #64748b; text-decoration: none;">gigconnact.de</a>
            </p>
        </div>
    `;
};
