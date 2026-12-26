/**
 * HTML-E-Mail-Template für den Launch-Countdown (Start für Veranstalter)
 * Für alle Musiker mit eigenem Account/Profil.
 * Stages: 'day0' | 'month1' | 'month2' | 'weekBefore' | 'dayBefore'
 */
module.exports = function getNrwAprilCountdownEmailHtml({
    userName,
    profileName,
    location,
    daysRemaining,
    stage,
    targetDateLabel = '01. April'
}) {
    const safeName = userName || 'Musiker';
    const safeProfile = profileName || 'Dein Act';
    const safeDays = Math.max(0, Number.isFinite(Number(daysRemaining)) ? Math.round(Number(daysRemaining)) : 0);

    const stageConfig = {
        day0: {
            headline: `Noch ${safeDays} ${safeDays === 1 ? 'Tag' : 'Tage'} bis zum Veranstalter-Start!`,
            intro: `Dein Musiker-Profil <strong>„${safeProfile}“</strong> ist jetzt dabei! Am <strong>${targetDateLabel}</strong> öffnen wir GigConnAct offiziell für Veranstalter – ab dann wirst du auf dem Gig-Markt vermehrt neue Events sehen und passende Anfragen erhalten.`
        },
        month1: {
            headline: `Nur noch ${safeDays} ${safeDays === 1 ? 'Tag' : 'Tage'} bis zum Veranstalter-Start!`,
            intro: `Du bist jetzt seit einem Monat mit <strong>„${safeProfile}“</strong> dabei. Die Vorbereitungen für die Öffnung für Veranstalter laufen auf Hochtouren – ab dem <strong>${targetDateLabel}</strong> wirst du auf dem Gig-Markt vermehrt neue Events sehen!`
        },
        month2: {
            headline: `Endspurt: Noch ${safeDays} ${safeDays === 1 ? 'Tag' : 'Tage'} bis zum Veranstalter-Start!`,
            intro: `Der Start rückt immer näher: Am <strong>${targetDateLabel}</strong> öffnen wir GigConnAct offiziell für Veranstalter – ab dann wirst du auf dem Gig-Markt vermehrt neue Events sehen und dein Profil <strong>„${safeProfile}“</strong> ist von Anfang an sichtbar.`
        },
        weekBefore: {
            headline: `Noch 1 Woche bis zum Veranstalter-Start!`,
            intro: `In genau 7 Tagen öffnen wir GigConnAct offiziell für Veranstalter – ab dann wirst du auf dem Gig-Markt vermehrt neue Events sehen. Mit <strong>„${safeProfile}“</strong> bist du ab dem ersten Tag direkt mit dabei!`
        },
        dayBefore: {
            headline: `Morgen geht es offiziell los!`,
            intro: `Der Countdown läuft auf 0: Morgen öffnen wir GigConnAct offiziell für Veranstalter – ab dann wirst du auf dem Gig-Markt vermehrt neue Events sehen. Halte dein Postfach und den Gig-Markt im Blick!`
        }
    };

    const cfg = stageConfig[stage] || stageConfig.day0;
    const countdownUnit = safeDays === 1 ? 'TAG' : 'TAGE';

    return `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; padding: 20px 12px; background-color: #f8fafc; color: #1e293b;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width: 580px; margin: 0 auto; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; overflow: hidden;">
                <tr>
                    <td style="padding: 26px 26px 10px; text-align: center;">
                        <img src="https://gigconnact.de/discoball.png" alt="GigConnAct" style="width: 52px; height: 52px; object-fit: contain; display: inline-block;">
                    </td>
                </tr>
                <tr>
                    <td style="padding: 6px 26px 20px;">
                        <!-- Email-sicherer Countdown-Banner mit solidem Fallback -->
                        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#6d28d9" style="background-color: #6d28d9; background-image: linear-gradient(135deg, #7c3aed 0%, #2563eb 100%); border-radius: 14px; text-align: center;">
                            <tr>
                                <td style="padding: 22px 18px; color: #ffffff; text-align: center;">
                                    <div style="font-size: 11px; font-weight: 800; letter-spacing: 1.4px; text-transform: uppercase; color: #e9d5ff; margin-bottom: 8px;">
                                        ⏳ COUNTDOWN ZUM VERANSTALTER-START
                                    </div>
                                    <div style="font-size: 52px; font-weight: 900; line-height: 1; letter-spacing: -1.5px; color: #ffffff; margin: 4px 0;">
                                        ${safeDays}
                                    </div>
                                    <div style="font-size: 13px; font-weight: 800; letter-spacing: 1px; text-transform: uppercase; color: #ffffff; margin-top: 8px;">
                                        ${countdownUnit}
                                    </div>
                                </td>
                            </tr>
                        </table>
                    </td>
                </tr>
                <tr>
                    <td style="padding: 0 26px 18px;">
                        <h2 style="margin: 0 0 12px; font-size: 20px; line-height: 1.3; color: #0f172a; text-align: center;">
                            ${cfg.headline}
                        </h2>
                        <p style="margin: 0 0 10px; font-size: 15px; line-height: 1.6; color: #334155;">Hallo ${safeName},</p>
                        <p style="margin: 0 0 18px; font-size: 15px; line-height: 1.6; color: #334155;">${cfg.intro}</p>

                        <!-- Gewinnspiel-Hinweis -->
                        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#ecfdf5" style="background-color: #ecfdf5; border: 1px solid #a7f3d0; border-radius: 12px; margin-bottom: 22px;">
                            <tr>
                                <td style="padding: 14px 16px; font-size: 14px; line-height: 1.55; color: #065f46;">
                                    <strong style="color: #047857;">🎁 Du nimmst automatisch am Gewinnspiel teil!</strong><br>
                                    Unter allen registrierten Musikerinnen und Musikern verlosen wir einen <strong>100 € Musicstore-Gutschein</strong>. Viel Glück!
                                </td>
                            </tr>
                        </table>

                        <div style="text-align: center; margin-bottom: 8px;">
                            <a href="https://www.gigconnact.de/#/events" style="background-color: #7c3aed; color: #ffffff; padding: 13px 26px; text-decoration: none; border-radius: 10px; font-weight: 700; font-size: 15px; display: inline-block;">
                                Zum Gig-Markt
                            </a>
                        </div>
                    </td>
                </tr>
                <tr>
                    <td style="padding: 14px 26px 20px; border-top: 1px solid #f1f5f9; text-align: center; font-size: 12px; color: #94a3b8;">
                        GigConnAct<br>Deine Kontakte für Live-Musik und Events · <a href="https://www.gigconnact.de/#/agb" style="color: #94a3b8; text-decoration: underline;">AGB &amp; Teilnahmebedingungen</a>
                    </td>
                </tr>
            </table>
        </div>
    `;
};
