'use strict';

const nodemailer = require('nodemailer');
const { SMTP, APP_BASE_URL, ALLOW_DEV_OUTBOX } = require('./config');
const { db } = require('./db');

let transporter = null;
if (SMTP.host && SMTP.user && SMTP.pass) {
    transporter = nodemailer.createTransport({
        host: SMTP.host,
        port: SMTP.port,
        secure: SMTP.secure,
        auth: {
            user: SMTP.user,
            pass: SMTP.pass
        }
    });
}

function escapeHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

async function sendTransactionalEmail({ userId = null, to, subject, html, text }) {
    let deliveryMode = 'local_outbox';
    if (transporter) {
        await transporter.sendMail({
            from: SMTP.from,
            to,
            subject,
            html,
            text
        });
        deliveryMode = 'smtp';
    } else if (!ALLOW_DEV_OUTBOX) {
        throw new Error('[MAILER] SMTP não configurado em ambiente de produção estrita.');
    }

    db.prepare(`
        INSERT INTO email_outbox (user_id, to_email, subject, html_body, text_body, delivery_mode, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(userId, to, subject, html, text, deliveryMode, new Date().toISOString());

    return { deliveryMode };
}

async function sendVerificationEmail({ userId, to, name, token, code }) {
    const verifyUrl = `${APP_BASE_URL}/api/auth/verify-email?token=${encodeURIComponent(token)}`;
    const safeName = escapeHtml(name);
    const subject = 'Sobrosa Royal Casino — Confirme o seu endereço de email';
    const html = `
        <div style="font-family: 'Outfit', Arial, sans-serif; background:#050b14; color:#ffffff; padding:32px; border-radius:12px; border:1px solid #1f2937;">
            <h2 style="color:#fbbf24; margin-top:0;">SOBROSA ROYAL CASINO</h2>
            <p>Olá <strong>${safeName}</strong>,</p>
            <p>Bem-vindo ao Sobrosa Royal Casino. Para ativar depósitos, bónus e jogos a dinheiro real, confirme o seu email introduzindo o código abaixo ou clicando na ligação segura:</p>
            <div style="background:#0f172a; border:1px solid #fbbf24; padding:16px 24px; border-radius:8px; font-size:28px; font-weight:800; letter-spacing:6px; text-align:center; color:#fbbf24; margin:20px 0;">
                ${escapeHtml(code)}
            </div>
            <p style="text-align:center; margin:24px 0;">
                <a href="${verifyUrl}" style="background:#ff8860; color:#ffffff; text-decoration:none; padding:12px 24px; border-radius:8px; font-weight:700;">Confirmar Email Agora</a>
            </p>
            <p style="color:#9ca3af; font-size:12px;">Este código expira em 30 minutos. Se não criou esta conta, ignore esta mensagem.</p>
        </div>
    `;
    const text = `Sobrosa Royal Casino\nOlá ${name},\nCódigo de verificação de email: ${code}\nOu confirme em: ${verifyUrl}\nExpira em 30 minutos.`;
    return sendTransactionalEmail({ userId, to, subject, html, text });
}

async function sendEmail2FACode({ userId, to, name, code }) {
    const safeName = escapeHtml(name);
    const subject = 'Sobrosa Royal Casino — Código de Segurança 2FA';
    const html = `
        <div style="font-family: 'Outfit', Arial, sans-serif; background:#050b14; color:#ffffff; padding:32px; border-radius:12px; border:1px solid #1f2937;">
            <h2 style="color:#fbbf24; margin-top:0;">VERIFICAÇÃO DE DOIS FATORES (2FA)</h2>
            <p>Olá <strong>${safeName}</strong>,</p>
            <p>Foi solicitado um código de autenticação de dois fatores para aceder à sua conta:</p>
            <div style="background:#0f172a; border:1px solid #ff8860; padding:16px 24px; border-radius:8px; font-size:28px; font-weight:800; letter-spacing:6px; text-align:center; color:#ff8860; margin:20px 0;">
                ${escapeHtml(code)}
            </div>
            <p style="color:#9ca3af; font-size:12px;">Expira em 10 minutos. Nunca partilhe este código com ninguém.</p>
        </div>
    `;
    const text = `Sobrosa Royal Casino - Código 2FA: ${code} (expira em 10 minutos).`;
    return sendTransactionalEmail({ userId, to, subject, html, text });
}

module.exports = {
    escapeHtml,
    sendTransactionalEmail,
    sendVerificationEmail,
    sendEmail2FACode
};
