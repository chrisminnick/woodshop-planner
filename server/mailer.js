'use strict';

// Sends email through the Netlify Email Integration function on the Netlify
// site (templates live in /emails/<name>/index.html in this repo).
// https://docs.netlify.com/extend/install-and-use/setup-guides/email-integration/
function createNetlifyMailer({ siteUrl, secret, from }) {
  return {
    configured: true,
    async send(template, { to, subject, parameters }) {
      const res = await fetch(`${siteUrl.replace(/\/$/, '')}/.netlify/functions/emails/${template}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'netlify-emails-secret': secret },
        body: JSON.stringify({ from, to, subject, parameters }),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Email function returned ${res.status}: ${text.slice(0, 200)}`);
      }
    },
  };
}

// Local development without email set up: print the message instead of sending it.
const consoleMailer = {
  configured: false,
  async send(template, { to, subject, parameters }) {
    console.log(`[email not configured] ${template} to ${to}: ${subject}\n${JSON.stringify(parameters, null, 2)}`);
  },
};

// Production without email set up: never print reset links to the logs,
// where anyone with log access could use them.
const disabledMailer = {
  configured: false,
  async send(template) {
    throw new Error(`Email is not configured; "${template}" was not sent.`);
  },
};

function mailerFromEnv(env) {
  const siteUrl = env.PUBLIC_URL;
  const secret = env.NETLIFY_EMAILS_SECRET;
  const from = env.EMAIL_FROM;
  if (siteUrl && secret && from) return createNetlifyMailer({ siteUrl, secret, from });
  return env.NODE_ENV === 'production' ? disabledMailer : consoleMailer;
}

module.exports = { createNetlifyMailer, consoleMailer, mailerFromEnv };
