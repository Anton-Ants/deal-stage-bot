// Fake Telegram (behind a SOCKS5 proxy), Yandex and Bitrix24 for the smoke test of the image.
import { readFileSync } from 'node:fs';
import { createServer as createHttps } from 'node:https';
import { connect, createServer } from 'node:net';
import type { Button } from '../../src/telegram.ts';
import { FakePortal, llmBody, rec, talkBody } from '../fakes.ts';

const portal = new FakePortal();
portal.person('Петренко Олег', '5', 'АВТОБУС');

let updatesSent = false;
/** the button «Перевести» under the plan, as the bot has sent it; pressed once */
let moveButton: string | undefined;
let pressed = false;
async function answer(host: string, path: string, body: string): Promise<Response> {
  if (host === 'portal.invalid') return portal.fetch('', { body });
  if (host === 'ai.api.cloud.yandex.net') {
    // The typed text goes to the talk first (phase 05): it is a work message.
    const talk = JSON.parse(body).response_format.json_schema.name === 'talk';
    return talk ? talkBody({ kind: 'work' }) : llmBody([rec('Петренко Олег', 'departure')]);
  }
  if (path.endsWith('/getUpdates')) {
    if (updatesSent) await new Promise((r) => setTimeout(r, 1000));
    const message = {
      message_id: 1,
      date: 1,
      from: { id: 42 },
      chat: { id: 42, type: 'private' },
      text: 'Петренко Олег выезд',
    };
    const chat = { message_id: 2, date: 1, chat: { id: 42, type: 'private' } };
    const press = { id: '1', from: { id: 42 }, data: moveButton, message: chat };
    const pressNow = updatesSent && moveButton !== undefined && !pressed;
    if (pressNow) pressed = true;
    const result = !updatesSent
      ? [{ update_id: 1, message }]
      : pressNow
        ? [{ update_id: 2, callback_query: press }]
        : [];
    updatesSent = true;
    return Response.json({ ok: true, result });
  }
  if (/\/(sendMessage|editMessageText)$/.test(path)) {
    const sent = JSON.parse(body) as { text: string; reply_markup?: { inline_keyboard: Button[][] } };
    console.log(`SENT ${sent.text.split('\n')[0]}`);
    moveButton ??= sent.reply_markup?.inline_keyboard
      .flat()
      .find((b) => b.callback_data.startsWith('m:'))?.callback_data;
  }
  return Response.json({ ok: true, result: { message_id: 2 } });
}

const tls = { key: readFileSync('/certs/key.pem'), cert: readFileSync('/certs/cert.pem') };
createHttps(tls, async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const response = await answer(req.headers.host ?? '', req.url ?? '', body);
  res.writeHead(response.status, { 'Content-Type': 'application/json' });
  res.end(await response.text());
}).listen(443);

// SOCKS5 without a password; only a domain name is accepted, as DNS must go through the proxy.
createServer((client) => {
  client.on('error', () => {});
  client.once('data', () => {
    client.write(Buffer.from([5, 0]));
    client.once('data', (request) => {
      const host = request.subarray(5, 5 + (request[4] ?? 0)).toString();
      if (request[3] !== 3 || host !== 'api.telegram.org') return client.destroy();
      const upstream = connect(443, '127.0.0.1', () => {
        client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
        client.pipe(upstream).pipe(client);
      });
      upstream.on('error', () => client.destroy());
    });
  });
}).listen(1080, () => console.log('READY'));
