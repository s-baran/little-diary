// Harmonogram przypomnień o dawce i strefa czasowa (APP_TZ).
//
// Pętla harmonogramu chodzi na zegarze rzeczywistym, więc test ustawia
// przypomnienie na BIEŻĄCĄ minutę w strefie serwera i restartuje backend:
// godzina wymagalna w chwili startu ma polecieć zaraz po nim (okno
// nadrabiania). Na pierwszy przebieg czekamy do 45 s, żeby nie przywiązywać
// się do dokładnego taktu pętli (w Node: 1 s po starcie, potem co 30 s).

'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, req, login, startFakePush, fakeSubKeys, hhmmIn, sleep } = require('./helpers');

/* `tz` to strefa, którą ustawiamy w APP_TZ (undefined = brak zmiennej),
   `effective` to strefa, w której serwer ma liczyć godziny.
   Kontrolne przypomnienie dostaje bieżącą godzinę w INNEJ strefie — nie może
   zadzwonić, bo w strefie serwera ta godzina jest dawno po oknie nadrabiania
   albo jeszcze przed nami. */
const CASES = [
  { name: 'domyślnie Europe/Warsaw', tz: undefined, effective: 'Europe/Warsaw', other: 'Asia/Kolkata' },
  { name: 'APP_TZ=Asia/Kolkata', tz: 'Asia/Kolkata', effective: 'Asia/Kolkata', other: 'UTC' },
  { name: 'nieznana APP_TZ wraca do Europe/Warsaw', tz: 'Mars/Olympus_Mons', effective: 'Europe/Warsaw', other: 'America/New_York' },
];

describe('harmonogram przypomnień', () => {
  for (const c of CASES) {
    test(c.name, { timeout: 120000 }, async () => {
      const push = await startFakePush();
      const srv = await startServer({ env: { APP_TZ: c.tz } });
      try {
        const token = await login(srv);
        const endpoint = push.endpoint('tel');
        assert.equal((await req(srv, '/api/push/subscribe', { token, body: { endpoint, keys: fakeSubKeys() } })).status, 200);

        // Upewniamy się, że kontrolna godzina rzeczywiście różni się od bieżącej
        // w strefie serwera (inna minuta w ciągu doby).
        let due = hhmmIn(c.effective);
        const wrong = hhmmIn(c.other);
        assert.notEqual(due, wrong);

        const r = await req(srv, '/api/sync', {
          token,
          body: {
            medRemindersChanges: [
              { medKey: 'paracetamol', label: 'Paracetamol', times: [due] },
              { medKey: 'other:kontrolny', label: 'Kontrolny', times: [wrong] },
              { medKey: 'ibuprom', label: 'Ibuprom', times: [due], enabled: false },
            ],
          },
        });
        assert.equal(r.status, 200, r.text);
        // Minuta mogła się zmienić w trakcie — wtedy `due` dalej jest
        // wymagalne (minutę temu, w oknie nadrabiania).

        await srv.restart();
        const hit = await push.waitFor((x) => x.path === '/push/tel', 45000);
        assert.ok(hit, 'przypomnienie nie zadzwonilo w 45 s. Logi:\n' + srv.logs);
        assert.equal(hit.body.length, 0, 'push przypomnienia ma tresc');
        assert.match(hit.headers.authorization || '', /^vapid t=/);
        assert.ok(Number(hit.headers.ttl) > 0);

        // Treść dla service workera: dokładnie jedno czekające przypomnienie
        // (wyłączone i kontrolne nie dzwonią).
        const p = await req(srv, '/api/push/pending', { token, body: { endpoint } });
        assert.equal(p.status, 200);
        assert.equal(p.json.pending, 1, JSON.stringify(p.json));
        assert.equal(p.json.medKey, 'paracetamol');
        assert.equal(p.json.child, 'main');
        assert.equal(p.json.title, 'Paracetamol');
        assert.ok(p.json.body.includes(due), 'tresc bez godziny ' + due + ': ' + p.json.body);

        // Nieznany adres nie dostaje szczegółów przypomnienia.
        const anon = await req(srv, '/api/push/pending', { token, body: { endpoint: push.endpoint('obcy') } });
        assert.equal(anon.json.pending, 0);
        assert.equal('medKey' in anon.json, false);

        // Restart nie dzwoni drugi raz tej samej godziny tego samego dnia.
        const count = push.to('tel').length;
        await srv.restart();
        await sleep(3000);
        assert.equal(push.to('tel').length, count, 'podwojny dzwonek po restarcie');
      } finally {
        await srv.cleanup();
        await push.close();
      }
    });
  }
});
