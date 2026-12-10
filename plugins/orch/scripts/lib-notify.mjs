// Discord / WhatsApp sender shared by notify.mjs and budget.mjs. Credentials come from plugin userConfig.
import { orch_option, orch_curl, orch_cut, rawurlencode } from './common.mjs';

/** Map-like object channel => "ok" | error. */
export function orch_notify_send(text) {
    const results = {};
    const short = (o) => o.slice(0, 200).trim();

    const discord = orch_option('discord_webhook_url');
    if (discord !== null) {
        const body = JSON.stringify({ username: 'orch', content: orch_cut(text, 1900) });
        const [code, o] = orch_curl([
            ['fail', null],
            ['url', discord],
            ['header', 'Content-Type: application/json'],
            ['data-binary', body],
        ]);
        results.discord = code === 0 ? 'ok' : `error ${code}: ${short(o)}`;
    }

    const phone = orch_option('whatsapp_phone');
    const key = orch_option('whatsapp_apikey');
    if (phone !== null && key !== null) {
        const provider = String(orch_option('whatsapp_provider', 'callmebot')).toLowerCase();
        let code;
        let o;
        if (provider === 'twilio') {
            const sid = key.split(':')[0];
            const from = String(orch_option('whatsapp_from', ''));
            [code, o] = orch_curl([
                ['fail', null],
                ['url', `https://api.twilio.com/2010-04-01/Accounts/${rawurlencode(sid)}/Messages.json`],
                ['user', key],
                ['data-urlencode', `From=whatsapp:${from}`],
                ['data-urlencode', `To=whatsapp:${phone}`],
                ['data-urlencode', `Body=${orch_cut(text, 1500)}`],
            ]);
        } else {
            const url = `https://api.callmebot.com/whatsapp.php?phone=${rawurlencode(phone)}&text=${rawurlencode(orch_cut(text, 1000))}&apikey=${rawurlencode(key)}`;
            [code, o] = orch_curl([['fail', null], ['url', url]]);
        }
        results.whatsapp = code === 0 ? 'ok' : `error ${code}: ${short(o)}`;
    }
    return results;
}
