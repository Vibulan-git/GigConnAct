/**
 * Template für Passwort zurücksetzen
 */
module.exports = function getPasswordResetEmailHtml({ link, name, role }) {
    const isOrganizer = role === 'organizer';
    const brandColor = isOrganizer ? '#0ea5e9' : '#7c3aed';
    const salutation = (!name || name === 'Nutzer' || name === 'GigConnAct Nutzer') ? 'Hallo,' : `Hallo ${name},`;

    return `
        <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #fafafa;">
            <div style="text-align: center; margin-bottom: 20px;">
                <img src="https://gigconnact.de/discoball.png" alt="GigConnAct Logo" style="width: 70px; height: 70px; object-fit: contain;">
            </div>
            <h2 style="color: ${brandColor}; margin-top: 0; font-size: 1.5rem; text-align: center;">Passwort zurücksetzen für GigConnAct 🔑</h2>
            <p>${salutation}</p>
            <p>wir haben eine Anfrage zum Zurücksetzen deines Passworts für deinen GigConnAct-Account erhalten. Klicke auf den folgenden Button, um ein neues Passwort festzulegen:</p>
            <p style="margin-top: 25px;">
                <a href="${link}" style="background: ${brandColor}; color: #fff; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold; display: inline-block;">Passwort zurücksetzen</a>
            </p>
            <p style="font-size: 0.85rem; color: #718096; margin-top: 20px;">
                Sollte der Button nicht funktionieren, kopiere bitte folgenden Link in deinen Browser:<br>
                <a href="${link}" style="color: ${brandColor}; word-break: break-all;">${link}</a>
            </p>
            <p style="font-size: 0.85rem; color: #e53e3e; margin-top: 15px;">
                Falls du diese Anfrage nicht gestellt hast, kannst du diese E-Mail einfach ignorieren. Dein Passwort bleibt unverändert.
            </p>
            <hr style="border: 0; border-top: 1px solid #e2e8f0; margin-top: 30px; margin-bottom: 15px;">
            <p style="font-size: 0.8rem; color: #a0aec0; text-align: center;">GigConnAct<br>Deine Kontakte für Live-Musik und Events</p>
        </div>
    `;
};
