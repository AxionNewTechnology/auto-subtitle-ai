// ============================================================
//  YOUR BUILT-IN KEY  -  copy this file to config.js and paste your key
//  (https://console.groq.com -> API Keys). Keep the quotes!
//  If a customer enters their own key in the popup, that key is
//  used instead. If they leave it empty, this key is used.
// ============================================================
const DEFAULT_GROQ_KEY = 'PASTE_YOUR_GROQ_KEY_HERE';

const HAS_DEFAULT_KEY = /^gsk_/.test(DEFAULT_GROQ_KEY);

// Show the collapsed "Advanced (optional)" section in the popup (own key, models, diagnose).
// Set to false to hide it completely from customers.
const SHOW_ADVANCED = true;
