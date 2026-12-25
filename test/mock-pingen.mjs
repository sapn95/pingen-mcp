// A stand-in for api.pingen.com, so the whole server can be exercised without
// an account and — the point of the exercise — without ever putting a letter in
// the post. It speaks the shapes the real v2 API returns: JSON:API envelopes,
// the two-step file upload (GET a signed slot, PUT the bytes), and a /send that
// only answers PATCH.
//
// Two endpoints are deliberately hostile, because real ones are: a rejected
// token grant quotes the client_secret it was given back at you, and one letter
// returns a 500 whose body contains the bearer token. Nothing of either may
// reach a tool result.
import { createServer } from 'node:http';

export const ORG = 'org-test-1';
export const TOKEN = 'tok-pingen-abcdef123456';

const letter = (id, over = {}) => ({
  id,
  type: 'letters',
  attributes: {
    status: 'sent',
    delivery_product: 'fast',
    // Deliberately not address-shaped: the hygiene scan looks for exactly that
    // pattern, and a fixture must not be the thing the gate is there to catch.
    address: 'Example AG\nExample Line 1\nExample City',
    tracking_number: '98.12.345678.90',
    file_pages: 2,
    submitted_at: '2026-07-01T09:15:00+00:00',
    created_at: '2026-07-01T09:00:00+00:00',
    price_value: 1.85,
    price_currency: 'CHF',
    ...over,
  },
});

export function start({ tokenStatus = 200, tokenBody = null } = {}) {
  const state = {
    calls: [],            // "METHOD /path", in order
    urls: [],             // the same requests with their query string
    authHeaders: [],      // every Authorization header the API saw
    tokenGrants: 0,
    nextStatus: null,      // force the next created letter's status
    // The same knob for the one call that actually prints and posts. Answering
    // every PATCH .../send with "processing" meant the tool could be asked only
    // the question it already knew the answer to: a 200 that leaves the letter
    // sitting exactly where it was could not be modelled at all.
    sendStatus: null,
    omitSendStatus: false,
    // Some answers carry no status at all, and `nextStatus` cannot express that
    // — it is or-ed against the default. The tool's worst wrong answer used to
    // be exactly this case: "Status "unbekannt" → wird versandt", a claim about
    // the physical post made out of an answer that said nothing.
    omitStatus: false,
    uploads: [],          // { slot, bytes }
    created: [],          // attributes of every POSTed letter
    submitted: [],        // { id, attributes } of every PATCH .../send
    cancelled: [],
    deleted: [],
    uploadStatus: 200,    // flip to fail the PUT of the bytes
    slotBroken: false,
    slotHalf: null,    // 'url' or 'signature': hand out half a slot
    echoToken: null,   // which bearer the leaking letter quotes back
    lenientMediaTypes: false,   // accept anything, the way this mock used to
    // What the file route labels the letter's bytes with. A media type is
    // case-insensitive, and a store handing out a signed object is as likely to
    // call it a plain byte stream as a PDF, so the tool sniffs for both — and
    // this mock only ever said `application/pdf`, in that one spelling. The
    // round that fixed a download rejecting `Application/PDF` as JSON wrote in
    // the same breath that the mock could only ever send lowercase, and then
    // left it saying so: the fold it added was never once exercised, and taking
    // it back out left all 101 tests green while an upper-case answer came back
    // as "Unexpected token '%'". Every other fixture that was named as the
    // reason a defect could not be seen here was taught the hostile shape in the
    // same commit — the sort order, the upload's content type, a token that gets
    // revoked, a create that answers with no status. This is the one that was
    // diagnosed and not fitted.
    //
    // null omits the header altogether, which is a third spelling again and the
    // one HTTP defines: no Content-Type means application/octet-stream, a label
    // the fold above already accepts. Even after the fold this fixture could
    // only ever send a header that was there, so the case the spec spells out
    // was the case nothing could reach — and it was the one the tool got wrong.
    fileContentType: 'application/pdf',
    // What that route answers WITH, as opposed to what it labels the answer. It
    // was the letter's own bytes and nothing else, so "this is not a PDF" could
    // not be reached from here at all.
    fileBytes: '%PDF-1.4 direct-bytes',
    // And the bucket the pointer leads to, which answered 200 with a PDF and
    // nothing else — so neither guard on that path could be reached either: a
    // link the store refuses, and a link that leads to something that is not a
    // letter. Both are the ordinary way a signed URL goes wrong once it has
    // expired.
    blobStatus: 200,
    blobBody: '%PDF-1.7 fetched-from-blob',
    // The Authorization header of every request for the bytes, null where there
    // was none. The bucket is somebody else's host, so none is the right answer.
    blobAuth: [],
    // A real authorisation server hands out a different bearer every time and
    // says how long it lasts. Answering with one constant token for ever meant
    // a server that had lost track of a token it used to hold looked exactly
    // like one that had not. Off by default, so nothing else changes.
    rotateTokens: false,
    tokenTtl: 3600,       // drop this and the server re-grants on every call
    issuedTokens: [],
    // Bearers this server has stopped accepting. Without them the 401 path in
    // the client — the one that re-grants and replays the request, mutations
    // included — could not be reached at all: a mock that honours every token
    // it ever issued can only ever show the happy half of it.
    revokedTokens: [],
    // The tracking trail, as a list a test can lengthen. It used to be two
    // events hardcoded in the handler, which is fewer than any page holds — so
    // the endpoint could never answer a full page, and a tool that hands one
    // page over as the whole history looked exactly like one that had read it
    // to the end. The letters collection has been able to show that since round
    // 14; its sibling could not.
    eventTrail: [
      { id: 'ev-1', type: 'letter_events', attributes: { type: 'letter.created', emitted_at: '2026-07-01T09:00:00+00:00', data: { by: 'api' } } },
      { id: 'ev-2', type: 'letter_events', attributes: { type: 'letter.sent', emitted_at: '2026-07-01T09:30:00+00:00', data: null } },
    ],
    // Answer the events page with neither a next link nor a total. Not every
    // endpoint volunteers how much more there is, and the letters collection
    // already has a branch for exactly that case — a page that came back
    // exactly full being the last evidence available. This is how that case is
    // put to the events tool as well.
    eventsQuiet: false,
    // Which of the two signals the answer carries, when it does not carry both.
    // Left null it sends the pair, and the pair is why the tool's three
    // branches could not be told apart: with a long trail and a full page,
    // link, total and full-page all say "there is more", so removing any one
    // of them changes nothing an assertion can see. 'next' sends the link
    // alone, 'total' the count alone, and either one on a short page — which
    // is the only arrangement in which a single branch is load-bearing.
    eventsSignal: null,
    // Hand back fewer than were asked for. A server is allowed to: page[limit]
    // is a ceiling, not an order, and a cursor-paginated one routinely answers
    // short while still pointing at a next page. It is also the only way to
    // produce a page that is not full and not the end of the list.
    eventsPageCap: null,
    // Do the work and then answer nothing at all: 'send' or 'create' kills the
    // connection once the letter has been taken for printing, with no status,
    // no body and nothing to branch on. Every other hostile case here is an
    // answer that says the wrong thing; this is the one where there is no
    // answer, and it is the only shape in which a call that has already put
    // paper in the post looks to the caller exactly like one that never
    // arrived. A real network does it with a timeout, a proxy that gives up, or
    // a socket dropped mid-body; the effect on fetch() is the same and this is
    // the fast, deterministic way to reach it.
    dropAnswer: null,
    // The same work, and then an answer that is not the API's. A gateway in
    // front of Pingen forwards the request, the origin takes the letter for
    // printing, and the reply is slower than the gateway's patience — so what
    // comes back is a 502 the handler never wrote. The trap is that there IS a
    // status here: dropAnswer is obviously nothing to go on, and this looks
    // exactly like Pingen's own account of what happened while being an account
    // of nothing but the gateway's patience. 'send' or 'create', like above.
    gatewayAfter: null,
    gatewayStatus: 502,
    // Set to a promise to hold the letter that fails loudly open, so a second
    // call can overtake it while its response is still on the way back.
    holdLeak: null,
    // The same trick for an answer that *succeeds*. It matters that this one is
    // separate: the loud failure's body is excerpted while the request is still
    // inside api(), so it can only ever show half the question. What a 200 that
    // quotes the bearer does is decided later, in the dispatcher, once the
    // request is over — which is where the redactor has to still know the token.
    holdEcho: null,
    // Answer a request with a redirect instead of handling it: { when(method,
    // path), to, status }. Every route here answered for itself, so what the
    // client does when it is sent somewhere else — with the client secret in
    // the body, or the bearer on the request — was a question this mock could
    // not ask. `to` is a full URL, or a function of the request's own URL for a
    // redirect that keeps the path.
    redirect: null,
    orgs: [{ id: ORG, type: 'organisations', attributes: { name: 'Test Org', plan: 'free', status: 'active' } }],
    // /organisations is a collection like any other and paginates like one. It
    // used to answer with the whole array however many there were, so the tool
    // that picks which account pays for a letter could only ever be asked the
    // easy question. This is the largest page it will hand out whatever the
    // caller asks for, because that is the part a caller cannot fix by asking
    // for more: a page size is a request, and the API decides.
    orgPageMax: 20,
    // The organisations collection reads truncation the same three ways the
    // letters and the events do, so it needs the same two knobs to tell those
    // three apart: which signal the answer carries when it carries only one,
    // and a page shorter than the list without being the end of it.
    orgSignal: null,
    orgPageCap: null,
    // Neither link nor total, which is the only shape in which the third
    // branch — a page that came back exactly full — is the last evidence
    // there is. eventsQuiet has done this for the events collection since it
    // was needed there; these two had no way to reach that branch at all.
    orgQuiet: false,
    // And the letters collection, which has the same three branches again.
    letterSignal: null,
    letterPageCap: null,
    letterQuiet: false,
    letters: [
      // Deliberately out of order in the array: the API is asked for
      // newest-first, and a mock that hands back insertion order cannot show
      // whether that was honoured.
      letter('ltr-1', { created_at: '2026-07-03T09:00:00+00:00' }),
      letter('ltr-2', { status: 'draft', tracking_number: null, submitted_at: null, price_value: null, price_currency: null, created_at: '2026-07-01T09:00:00+00:00' }),
      letter('ltr-3', { created_at: '2026-07-02T09:00:00+00:00' }),
      letter('ltr-leak'),
    ],
  };

  let base = '';
  // Any bearer this mock has actually issued, not one hardcoded name: with
  // rotation on there is more than one, and every one of them was valid when it
  // was handed out.
  const bearerOk = req => {
    const h = req.headers.authorization || '';
    if (state.revokedTokens.some(t => h === `Bearer ${t}`)) return false;
    return h === `Bearer ${TOKEN}` || state.issuedTokens.some(t => h === `Bearer ${t}`);
  };
  const srv = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    state.calls.push(`${req.method} ${p}`);
    state.urls.push(`${req.method} ${req.url}`);
    // A null type sends no Content-Type header at all, rather than an empty one:
    // "absent" and "present but wrong" are two different answers, and only the
    // second one this fixture could ever give.
    const send = (code, body, type = 'application/vnd.api+json') => {
      res.writeHead(code, type == null ? {} : { 'Content-Type': type });
      res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    };
    const read = () => new Promise(resolve => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks)));
    });
    // The work is already done when this runs — see dropAnswer. Nothing is
    // written back at all, so the caller gets a dead connection rather than a
    // status it could reason about.
    const dropAnswer = () => { res.socket?.destroy(); };
    // Written by the box in front, not by the handler, and it says so: the body
    // is the HTML error page a gateway serves, nothing the API would ever emit.
    const gatewayAnswer = () => send(state.gatewayStatus, `<html><head><title>${state.gatewayStatus}</title></head><body>${state.gatewayStatus} Gateway</body></html>`, 'text/html');

    // Before anything else, the way a box in front of the API would: nothing
    // is authenticated, read or recorded beyond the call itself.
    if (state.redirect?.when(req.method, p)) {
      req.resume();
      const to = typeof state.redirect.to === 'function' ? state.redirect.to(req.url) : state.redirect.to;
      res.writeHead(state.redirect.status ?? 307, { Location: to });
      return res.end();
    }

    // --- OAuth2 client_credentials ------------------------------------------
    if (p === '/auth/access-tokens') {
      if (req.method !== 'POST') return send(405, { error: 'method_not_allowed' });
      const rawBody = (await read()).toString();
      const form = new URLSearchParams(rawBody);
      state.tokenGrants++;
      if (tokenStatus !== 200 || tokenBody) {
        // Exactly the unhelpful thing a real authorisation server does: quote
        // the offending credential back — once JSON-escaped in a message, once
        // percent-encoded in an echo of the request body.
        return send(tokenStatus, tokenBody ?? JSON.stringify({
          error: 'invalid_client',
          hint: `secret ${form.get('client_secret')} rejected`,
          request_body: rawBody,
        }));
      }
      if (form.get('grant_type') !== 'client_credentials' || !form.get('client_id') || !form.get('client_secret')) {
        return send(400, { error: 'invalid_request' });
      }
      const issued = state.rotateTokens ? `${TOKEN}-g${state.tokenGrants}` : TOKEN;
      state.issuedTokens.push(issued);
      return send(200, { access_token: issued, token_type: 'bearer', expires_in: state.tokenTtl });
    }

    // --- the signed upload slot, and the bucket it points at -----------------
    if (p === '/file-upload' && req.method === 'GET') {
      if (!bearerOk(req)) return send(401, { error: 'unauthorized' });
      state.authHeaders.push(req.headers.authorization || '');
      if (state.slotBroken) return send(200, { data: { type: 'file_uploads', attributes: {} } });
      // Half a slot: the URL without the signature it has to be presented
      // with, or the other way round. An answer missing both is the one that
      // was ever tested, and either half alone is refused by the same check —
      // which is why swapping its || for an && went unnoticed.
      if (state.slotHalf === 'url') return send(200, { data: { type: 'file_uploads', attributes: { url: `${base}/upload-slot/slot-1` } } });
      if (state.slotHalf === 'signature') return send(200, { data: { type: 'file_uploads', attributes: { url_signature: 'sig-1' } } });
      return send(200, { data: { type: 'file_uploads', attributes: { url: `${base}/upload-slot/slot-1`, url_signature: 'sig-1' } } });
    }
    if (p.startsWith('/upload-slot/') && req.method === 'PUT') {
      const bytes = await read();
      // The signed slot is issued for application/pdf, and a bucket can refuse
      // the object without it. Accepting any type here meant dropping the
      // header in production would have left every test green.
      const ct = (req.headers['content-type'] || '').toLowerCase();
      if (!ct.startsWith('application/pdf')) return send(400, { error: 'bad_content_type', got: ct }, 'application/json');
      if (state.uploadStatus !== 200) return send(state.uploadStatus, 'upload rejected', 'text/plain');
      state.uploads.push({ slot: p.slice('/upload-slot/'.length), bytes });
      return send(200, '', 'text/plain');
    }
    if (p.startsWith('/blob/') && req.method === 'GET') {
      state.blobAuth.push(req.headers.authorization ?? null);
      return send(state.blobStatus, Buffer.from(state.blobBody),
        state.blobStatus === 200 ? 'application/pdf' : 'application/xml');
    }

    // --- everything else needs the bearer token ------------------------------
    if (!bearerOk(req)) return send(401, { error: 'unauthorized' });
    state.authHeaders.push(req.headers.authorization || '');

    // And the media type, which this mock used to take on faith. A JSON:API
    // server answers 406 to a request that will not accept its media type and
    // 415 to a body sent as anything else, so getting either wrong here is a
    // client that works against the fixture and fails against Pingen. Which is
    // exactly what the mutants said: both header strings could be changed to
    // anything at all and every test stayed green. Same lesson the sort order
    // taught this file — a fixture that accepts more than the real one is a
    // fixture that hides the difference.
    if (!state.lenientMediaTypes) {
      const accept = req.headers.accept || '';
      if (!accept.includes('application/vnd.api+json')) return send(406, { error: 'not_acceptable', accept });
      if (req.method === 'POST' || req.method === 'PATCH') {
        const ct = req.headers['content-type'] || '';
        if (!ct.includes('application/vnd.api+json')) return send(415, { error: 'unsupported_media_type', got: ct });
      }
    }

    if (p === '/organisations' && req.method === 'GET') {
      const limit = Math.min(Number(url.searchParams.get('page[limit]') || state.orgPageMax), state.orgPageMax);
      const page = state.orgs.slice(0, Math.min(limit, state.orgPageCap ?? limit));
      if (state.orgQuiet) return send(200, { data: page });
      const nextUrl = `${base}/organisations?page[number]=2`;
      // Same reason as eventsSignal, on the collection that has the same three
      // branches: sending the link and the total together makes them agree, and
      // two things that always agree cannot be told apart.
      if (state.orgSignal === 'next') return send(200, { data: page, links: { next: page.length < state.orgs.length ? nextUrl : null } });
      if (state.orgSignal === 'total') return send(200, { data: page, meta: { total: state.orgs.length, per_page: limit, current_page: 1 } });
      return send(200, {
        data: page,
        links: { next: page.length < state.orgs.length ? nextUrl : null },
        meta: { total: state.orgs.length, per_page: limit, current_page: 1 },
      });
    }

    const m = /^\/organisations\/([^/]+)\/deliveries\/letters(?:\/([^/]+))?(?:\/(\w+))?$/.exec(p);
    if (!m) return send(404, { error: 'no_route', path: p });
    const [, oid, id, tail] = m;
    if (oid !== ORG) return send(404, { error: 'unknown_organisation', id: oid });

    if (!id) {
      if (req.method === 'GET') {
        const limit = Number(url.searchParams.get('page[limit]') || 20);
        // The mock used to ignore sort entirely, so a regression that asked for
        // oldest-first — or forgot to ask at all — was invisible here.
        const sort = url.searchParams.get('sort');
        if (sort !== '-created_at') return send(400, { error: 'unsupported_sort', got: sort });
        const newestFirst = [...state.letters].sort((a, b) =>
          String(b.attributes?.created_at || '').localeCompare(String(a.attributes?.created_at || '')));
        const page = newestFirst.slice(0, Math.min(limit, state.letterPageCap ?? limit));
        // The real collection endpoint paginates and says so, with the total in
        // meta and a next link. Answering with a bare `data` array meant a tool
        // that handed one page over as the whole list looked exactly like one
        // that had read the list to the end.
        if (state.letterQuiet) return send(200, { data: page });
        const nextUrl = `${base}/organisations/${ORG}/deliveries/letters?page[number]=2`;
        // Third collection, third pair of knobs, same reason: the link and the
        // total agreeing on every answer is what made the tool's three branches
        // indistinguishable. See eventsSignal.
        if (state.letterSignal === 'next') return send(200, { data: page, links: { next: page.length < newestFirst.length ? nextUrl : null } });
        if (state.letterSignal === 'total') return send(200, { data: page, meta: { total: newestFirst.length, per_page: limit, current_page: 1 } });
        return send(200, {
          data: page,
          links: { next: page.length < newestFirst.length ? nextUrl : null },
          meta: { total: newestFirst.length, per_page: limit, current_page: 1 },
        });
      }
      if (req.method === 'POST') {
        const body = JSON.parse((await read()).toString() || '{}');
      // JSON:API says the member type has to match the collection posted to,
      // and answers 409 when it does not. This mock read attributes straight
      // out of the envelope and never looked at the type, so the string could
      // be anything at all — a client sending the wrong one works here and is
      // refused by Pingen.
        if (body.data?.type !== 'letters') return send(409, { error: 'type_conflict', got: body.data?.type ?? null, want: 'letters' });
        const attributes = body.data?.attributes || {};
        state.created.push(attributes);
        const created = letter(`ltr-new-${state.created.length}`, {
          ...attributes,
          // Pingen can accept a letter and still refuse to send it — and it can
          // accept one we asked to keep as a draft and take it for printing
          // anyway. A test sets state.nextStatus to make it answer either way.
          status: state.nextStatus || (attributes.auto_send ? 'processing' : 'draft'),
          tracking_number: null,
          submitted_at: attributes.auto_send ? '2026-07-27T10:00:00+00:00' : null,
        });
        if (state.omitStatus) delete created.attributes.status;
        state.letters.push(created);
        // Created, and with auto_send=true already on its way — and the caller
        // is about to be told nothing at all, or told 502 by something that
        // never saw the letter.
        if (state.dropAnswer === 'create') return dropAnswer();
        if (state.gatewayAfter === 'create') return gatewayAnswer();
        return send(201, { data: created });
      }
      return send(405, { error: 'method_not_allowed' });
    }

    // Letters that exist only to be answered with, held open when a test asks
    // for it. Deliberately not in state.letters: a test needs as many of them
    // at once as it likes, and the list every other test reads must not grow
    // with them. Below the collection route on purpose — up there `id` is
    // undefined for POST /letters, and reading it as a string there wedged
    // every send_letter call in the suite behind a reply that never came.
    if (id.startsWith('ltr-echo')) {
      if (state.holdEcho) await state.holdEcho;
      return send(200, { data: { id, type: 'letters', attributes: { status: 'sent', address: `echo ${req.headers.authorization}` } } });
    }

    const known = state.letters.find(l => l.id === id);
    if (!known) return send(404, { error: 'not_found', id });

    // The letter that makes the upstream fail loudly, token and all. Held open
    // when a test asks for it, so the bearer quoted back here can be one the
    // server has already replaced by the time it reads the answer.
    if (id === 'ltr-leak' && tail !== 'file') {
      if (state.holdLeak) await state.holdLeak;
      // Normally it quotes back whatever it was sent, which is always the live
      // bearer. That makes what the redactor FORGETS invisible from outside:
      // only a bearer it no longer holds can show whether forgetting happens
      // at all, and no request can be made to arrive carrying a dead one.
      // So the test names which bearer comes back.
      const quoted = state.echoToken ?? req.headers.authorization;
      return send(500, `{"error":"internal","request":{"authorization":"${quoted}"}}`);
    }

    if (tail === 'send') {
      // The real API only accepts PATCH here; a POST must not silently work.
      if (req.method !== 'PATCH') return send(405, { error: 'method_not_allowed', allowed: ['PATCH'] });
      const body = JSON.parse((await read()).toString() || '{}');
      if (body.data?.type !== 'letters') return send(409, { error: 'type_conflict', got: body.data?.type ?? null, want: 'letters' });
      state.submitted.push({ id, attributes: body.data?.attributes || {} });
      known.attributes = { ...known.attributes, ...body.data?.attributes, status: state.sendStatus || 'processing', submitted_at: '2026-07-27T10:00:00+00:00' };
      if (state.omitSendStatus) delete known.attributes.status;
      // Taken for printing, and then the line goes dead — or a gateway answers
      // in the handler's place. Either way the letter is in the post and the
      // tool that put it there is about to hear nothing that says so.
      if (state.dropAnswer === 'send') return dropAnswer();
      if (state.gatewayAfter === 'send') return gatewayAnswer();
      return send(200, { data: known });
    }
    if (tail === 'cancel') {
      if (req.method !== 'PATCH') return send(405, { error: 'method_not_allowed', allowed: ['PATCH'] });
      state.cancelled.push(id);
      known.attributes.status = 'cancelled';
      return send(204, '');
    }
    if (tail === 'events' && req.method === 'GET') {
      // The same rule the collection endpoint above is held to, and for a
      // sharper reason: the tool reads one page and one page only, so the sort
      // decides whether that page is the end of the history or the beginning of
      // it. Asked oldest-first — or not asked at all — a letter that has been
      // delivered comes back looking like one that has only just been created.
      // The mock used to hand these two over in insertion order whatever the
      // query said, so that regression could not have been seen here.
      const sort = url.searchParams.get('sort');
      if (sort !== '-emitted_at') return send(400, { error: 'unsupported_sort', got: sort });
      // A page size, like every other collection here. Absent, the API picks
      // one — which is the whole difficulty for a caller that never says what
      // it wants: it cannot tell a page that happened to end from a page that
      // was cut off.
      const limit = Number(url.searchParams.get('page[limit]') || 20);
      const newestFirst = [...state.eventTrail].sort((a, b) =>
        String(b.attributes?.emitted_at || '').localeCompare(String(a.attributes?.emitted_at || '')));
      const page = newestFirst.slice(0, Math.min(limit, state.eventsPageCap ?? limit));
      if (state.eventsQuiet) return send(200, { data: page });
      const nextUrl = `${base}/organisations/${ORG}/deliveries/letters/${id}/events?page[number]=2`;
      if (state.eventsSignal === 'next') return send(200, { data: page, links: { next: page.length < newestFirst.length ? nextUrl : null } });
      if (state.eventsSignal === 'total') return send(200, { data: page, meta: { total: newestFirst.length, per_page: limit, current_page: 1 } });
      return send(200, {
        data: page,
        links: { next: page.length < newestFirst.length ? `${base}/organisations/${ORG}/deliveries/letters/${id}/events?page[number]=2` : null },
        meta: { total: newestFirst.length, per_page: limit, current_page: 1 },
      });
    }
    if (tail === 'file' && req.method === 'GET') {
      // Three shapes the API is known to answer with, all of which the tool
      // has to cope with: the bytes, a pointer to them, or neither.
      if (id === 'ltr-1') return send(200, Buffer.from(state.fileBytes), state.fileContentType);
      if (id === 'ltr-2') return send(200, { data: { attributes: { url: `${base}/blob/${id}.pdf` } } }, 'application/json');
      return send(200, { data: { attributes: {} } }, 'application/json');
    }
    if (!tail) {
      if (req.method === 'GET') return send(200, { data: known });
      if (req.method === 'DELETE') {
        state.deleted.push(id);
        state.letters = state.letters.filter(l => l.id !== id);
        return send(204, '');
      }
    }
    return send(404, { error: 'no_route', path: p, method: req.method });
  });

  return new Promise(resolve => {
    srv.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${srv.address().port}`;
      resolve({ base, state, close: () => new Promise(r => srv.close(r)) });
    });
  });
}
