/**
 * Template für Events im Umkreis eines Musikers (Ultra-Kompakt im Listen-Stil)
 */
module.exports = function getRadiusEventEmailHtml({ userName, matches, profileId }) {
    const brandColor = '#7c3aed';
    const marketUrl = `https://gigconnact.de/#/events${profileId ? `?musicianId=${encodeURIComponent(profileId)}` : ''}`;

    const cleanPhotoUrl = (url) => {
        if (!url || typeof url !== 'string') return 'https://gigconnact.de/discoball.png';
        if (url.startsWith('data:image/')) {
            return 'https://gigconnact.de/discoball.png';
        }
        return url;
    };

    const safeMatches = Array.isArray(matches) ? matches : [];

    const rowsHtml = safeMatches.map((event, idx) => {
        const title = event.title || event.name || 'Neuer Gig';
        const isLast = idx === safeMatches.length - 1;
        const borderBottom = isLast ? 'none' : '1px solid #f1f5f9';

        const rawPhotoUrl = (event.photos && event.photos.length > 0 ? event.photos[0] : null) || event.image || 'https://gigconnact.de/discoball.png';
        const photoUrl = cleanPhotoUrl(rawPhotoUrl);

        const loc = event.location || 'Deutschlandweit';
        let dateStr = event.date || 'Termin nach Absprache';
        if (Array.isArray(event.dates) && event.dates.length > 0) {
            dateStr = event.dates[0];
        }
        const eventType = event.type || event.eventType || 'Event';
        const itemUrl = `https://gigconnact.de/#/events?id=${encodeURIComponent(event.id)}${profileId ? `&musicianId=${encodeURIComponent(profileId)}` : ''}`;

        return `
            <tr>
                <td style="padding: 10px 14px; border-bottom: ${borderBottom}; vertical-align: middle;">
                    <table role="presentation" style="width: 100%; border-collapse: collapse;">
                        <tr>
                            <!-- Compact Thumbnail -->
                            <td style="width: 50px; vertical-align: middle; padding-right: 11px;">
                                <a href="${itemUrl}" style="text-decoration: none; display: block;">
                                    <img src="${photoUrl}" alt="${title}" width="42" height="42" style="width: 42px; height: 42px; border-radius: 9px; object-fit: cover; display: block; border: 1px solid #e2e8f0; background-color: #0f172a;">
                                </a>
                            </td>
                            <!-- Title & 1-line basic meta -->
                            <td style="vertical-align: middle; font-family: Arial, sans-serif;">
                                <div style="margin: 0 0 3px 0; line-height: 1.25;">
                                    <a href="${itemUrl}" style="font-size: 14px; font-weight: 800; color: ${brandColor}; text-decoration: none;">${title}</a>
                                </div>
                                <div style="font-size: 12px; color: #64748b; line-height: 1.35;">
                                    ${loc} &middot; ${dateStr} &middot; ${eventType}
                                </div>
                            </td>
                        </tr>
                    </table>
                </td>
            </tr>
        `;
    }).join('');

    const count = safeMatches.length;
    const headingText = count === 1
        ? 'Neues Event in deiner Umgebung!'
        : `${count} neue Events in deiner Umgebung!`;

    return `
        <div style="font-family: Arial, sans-serif; padding: 24px 16px; color: #1e293b; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 16px; background: #f8fafc;">
            <!-- Brand Logo Header -->
            <div style="text-align: center; margin-bottom: 14px;">
                <img src="https://gigconnact.de/discoball.png" alt="GigConnAct Logo" width="52" height="52" style="width: 52px; height: 52px; object-fit: contain; display: inline-block;">
            </div>

            <h2 style="color: ${brandColor}; margin: 0 0 10px 0; font-size: 20px; text-align: center; font-weight: 800; line-height: 1.3;">${headingText}</h2>

            <p style="font-size: 14px; line-height: 1.5; color: #334155; text-align: center; margin: 0 0 20px 0;">
                Hallo <strong>${userName}</strong>, in deinem angegebenen Umkreis ${count === 1 ? 'wurde heute ein neues Event' : `wurden heute ${count} neue Events`} veröffentlicht:
            </p>

            <!-- Compact List Container -->
            <table role="presentation" style="width: 100%; border-collapse: separate; border-spacing: 0; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 14px; overflow: hidden;">
                ${rowsHtml}
            </table>

            <!-- Teaser Note -->
            <p style="font-size: 12.5px; color: #64748b; text-align: center; margin: 16px 0 14px 0; line-height: 1.5;">
                Budget, Spielzeit, Technik &amp; Beschreibung findest du direkt auf GigConnAct.
            </p>

            <!-- Bottom Market CTA -->
            <div style="text-align: center;">
                <a href="${marketUrl}" style="display: block; background: ${brandColor}; color: #ffffff; padding: 12px 20px; text-decoration: none; border-radius: 10px; font-weight: 700; font-size: 14px; font-family: Arial, sans-serif;">
                    Zum Gig-Markt
                </a>
            </div>

            <hr style="border: 0; border-top: 1px solid #e2e8f0; margin: 22px 0 14px 0;">
            <p style="font-size: 12px; color: #94a3b8; text-align: center; margin: 0;">GigConnAct &middot; Deine Kontakte für Live-Musik und Events</p>
        </div>
    `;
};
