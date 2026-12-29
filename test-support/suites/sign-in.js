'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const h = require('../harness');

const { KINDS } = h;

const base64Url = (object) => Buffer.from(JSON.stringify(object)).toString('base64url');

// Every way a request can fail to be signed in. Each must be refused with 401, on issue, edit AND delete.
// The token of a real user is used where only the token itself is wrong, so that is the ONLY reason to refuse.
function badSignIns() {
  const staff = h.state.staff;
  const inOneHour = Math.floor(Date.now() / 1000) + 3600;
  return [
    ['no Authorization header', { auth: null }],
    ['an expired token', { auth: h.tokenFor(staff.id, { expiresIn: -10 }) }],
    ['a token signed with another secret', { auth: h.tokenFor(staff.id, { expiresIn: '1h' }, 'another-secret') }],
    ['a token of a user that does not exist', { auth: h.tokenFor(h.UNKNOWN_ID) }],
    ['an unsigned token (algorithm none)', { auth: `${base64Url({ alg: 'none', typ: 'JWT' })}.${base64Url({ id: staff.id, exp: inOneHour })}.` }],
    ['a token signed with another algorithm', { auth: h.tokenFor(staff.id, { expiresIn: '1h', algorithm: 'HS512' }) }],
    ['a token that is not valid yet', { auth: jwt.sign({ id: staff.id, nbf: inOneHour }, h.JWT_SECRET, { expiresIn: '2h' }) }],
    ['a token with no user inside', { auth: jwt.sign({ name: 'nobody' }, h.JWT_SECRET, { expiresIn: '1h' }) }],
    ['text that is not a token', { auth: 'not-a-token' }],
    ['Basic credentials', { authorization: `Basic ${Buffer.from(`${h.STAFF_EMAIL}:${h.STAFF_PASSWORD}`).toString('base64')}` }],
    ['the word Bearer and no token', { authorization: 'Bearer' }],
    ['a good token without the word Bearer', { authorization: staff.token }],
    ['a good token after another word', { authorization: `Token ${staff.token}` }],
  ];
}

// The three actions that need a signed-in person, each with a valid request (so only the sign-in can be the reason).
const ACTIONS = [
  ['issue', false, (k, id, number, opts) => h.issueReply(k, id, {}, opts)],
  ['edit', true, (k, id, number, opts) => h.editReply(k, id, number, {}, opts)],
  ['delete', true, (k, id, number, opts) => h.removeReply(k, id, number, opts)],
];

module.exports = function signInSuite() {
  describe('sign-in', () => {
    for (const k of KINDS) {
      for (const [name, hasCertificate, call] of ACTIONS) {
        it(`${k.name}: ${name} refuses every kind of bad sign-in with 401 and changes nothing`, async () => {
          let id;
          let number;
          if (hasCertificate) ({ id, number } = await h.makeIssued(k));
          else id = (await k.make())._id;

          const saved = h.plain(await h.rawRecord(k, id));
          const highest = await h.highestIn(k);
          for (const [label, opts] of badSignIns()) {
            const reply = await call(k, id, number, opts);
            assert.equal(reply.status, 401, `${name} with ${label}: ${reply.text}`);
            assert.equal(reply.headers.get('www-authenticate'), 'Bearer', label);
            assert.ok(reply.json && typeof reply.json.error === 'string', `${label}: a plain message`);
          }
          assert.deepEqual(h.plain(await h.rawRecord(k, id)), saved, 'the record was not touched');
          assert.equal(await h.highestIn(k), highest, 'no number was used');
        });
      }
    }

    it('the sign-in is checked first: a bad token with a wrong body, or an unknown record, still gets 401', async () => {
      for (const k of KINDS) {
        for (const id of [h.UNKNOWN_ID, h.MALFORMED_ID]) {
          assert.equal((await h.issueReply(k, id, {}, { auth: null })).status, 401, `issue ${id}`);
          assert.equal((await h.editReply(k, id, 'x', {}, { auth: null })).status, 401, `edit ${id}`);
          assert.equal((await h.removeReply(k, id, 'x', { auth: null })).status, 401, `delete ${id}`);
        }
        const record = await k.make();
        const wrongBody = await h.issueReply(k, record._id, { closureDate: 'x', closureAmount: '-1' }, { auth: null });
        assert.equal(wrongBody.status, 401, 'a wrong body without a token is a 401, not a 400');
        const { id, number } = await h.makeIssued(k);
        assert.equal((await h.editReply(k, id, 'wrong-number', { closureAmount: '-1' }, { auth: null })).status, 401);
        assert.equal((await h.removeReply(k, id, number, { auth: 'junk' })).status, 401);
      }
    });

    it('a good token works on all three, for the first person and for a second person', async () => {
      for (const k of KINDS) {
        for (const person of [h.state.staff, h.state.second]) {
          const record = await k.make();
          const issued = await h.issueReply(k, record._id, {}, { auth: person.token });
          assert.equal(issued.status, 201, issued.text);
          const number = issued.json.certificateNo;
          const edited = await h.editReply(k, record._id, number, {}, { auth: person.token });
          assert.equal(edited.status, 200, edited.text);
          const removed = await h.removeReply(k, record._id, number, { auth: person.token });
          assert.equal(removed.status, 200, removed.text);
        }
      }
    });

    it('a validly signed token whose id is not a user id lets nothing through and changes nothing', async () => {
      // Only the server can sign such a token (the login route always signs a real user id), so this is a robustness check.
      const token = h.tokenFor('this-is-not-an-object-id');
      for (const k of KINDS) {
        const fresh = await k.make();
        const { id, number } = await h.makeIssued(k);
        const saved = [h.plain(await h.rawRecord(k, fresh._id)), h.plain(await h.rawRecord(k, id))];
        const replies = [
          ['issue', await h.issueReply(k, fresh._id, {}, { auth: token })],
          ['edit', await h.editReply(k, id, number, {}, { auth: token })],
          ['delete', await h.removeReply(k, id, number, { auth: token })],
        ];
        for (const [name, reply] of replies) assert.equal(reply.status, 401, `${k.name} ${name}: ${reply.text.slice(0, 200)}`);
        assert.deepEqual([h.plain(await h.rawRecord(k, fresh._id)), h.plain(await h.rawRecord(k, id))], saved, 'nothing was touched');
      }
    });

    it('a user that was removed after signing in is refused at once', async () => {
      const gone = await h.registerUser('Temporary Staff', h.THIRD_EMAIL, 'test-password-3');
      const token = h.tokenFor(gone.id);
      const first = await h.FD.make();
      assert.equal((await h.issueReply(h.FD, first._id, {}, { auth: token })).status, 201, 'the token works while the user exists');

      await h.rawCollection('users').deleteOne({ _id: h.objectId(gone.id) });
      const second = await h.FD.make();
      const reply = await h.issueReply(h.FD, second._id, {}, { auth: token });
      assert.equal(reply.status, 401);
      assert.equal((await h.viewReply(h.FD, second._id)).json.current, null, 'nothing was issued');
    });
  });
};
