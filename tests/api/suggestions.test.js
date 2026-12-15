// /api/suggestions — podpowiedzi nazw wpisywanych ręcznie ("Inne…" w lekach
// i objawach). Osobna lista dla każdej osoby, wspólna dla telefonów.

'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, req, login } = require('./helpers');

let srv;
let token;
before(async () => { srv = await startServer(); token = await login(srv); });
after(async () => { await srv.cleanup(); });

const post = (body) => req(srv, '/api/suggestions', { token, body });

test('GET dla świeżej osoby: puste listy i kształt {child, med, symptom}', async () => {
  const r = await req(srv, '/api/suggestions?child=main', { token });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { child: 'main', med: [], symptom: [] });
  const d = await req(srv, '/api/suggestions', { token });
  assert.equal(d.json.child, 'main', 'brak child to osoba main');
});

// Najczęściej używane na górze; wielkość liter i spacje nie robią duplikatów,
// a pisownia pochodzi z ostatniego użycia.
test('dodawanie: kolejność po liczbie użyć, bez duplikatów różniących się wielkością liter', async () => {
  const r = await post({
    child: 'main',
    ops: [
      { op: 'add', field: 'med', name: 'Floxal', at: 1000 },
      { op: 'add', field: 'med', name: 'Nurofen', at: 2000 },
      { op: 'add', field: 'med', name: 'nurofen ', at: 3000 },
      { op: 'add', field: 'symptom', name: 'Ból ucha', at: 4000 },
    ],
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { child: 'main', med: ['nurofen', 'Floxal'], symptom: ['Ból ucha'] });
});

test('usuwanie i osobne listy dla osób', async () => {
  const r = await post({ child: 'main', ops: [{ op: 'del', field: 'med', name: 'NUROFEN' }] });
  assert.deepEqual(r.json.med, ['Floxal']);
  const other = await req(srv, '/api/suggestions?child=kid-2', { token });
  assert.deepEqual(other.json, { child: 'kid-2', med: [], symptom: [] });
});

test('złe wejście to 400', async () => {
  assert.equal((await req(srv, '/api/suggestions?child=Zla!', { token })).status, 400);
  assert.equal((await post({ child: 'Zla!', ops: [] })).status, 400);
  assert.equal((await post({ child: 'main', ops: [{ op: 'xxx', field: 'med', name: 'a' }] })).status, 400);
  assert.equal((await post({ child: 'main', ops: [{ op: 'add', field: 'inne', name: 'a' }] })).status, 400);
  assert.equal((await post({ child: 'main', ops: [{ op: 'add', field: 'med', name: '   ' }] })).status, 400);
  const many = Array.from({ length: 201 }, (_, i) => ({ op: 'add', field: 'med', name: 'x' + i }));
  assert.equal((await post({ child: 'main', ops: many })).status, 400);
});
