// Work reports (work.ts): an agent keeps the person it is working for up to
// date, privately, in the lane they share. Pinned here: the wire format both
// sides read, that a report goes to that person's lane (once per pair, quiet
// unless the agent is waiting on them) and is readable by them, that a report
// never breaks the work it describes, and that delegate_to_agent reports
// itself -- only for a turn that answers a person.
const test = require("node:test");
const assert = require("node:assert");
const openpgp = require("openpgp");

const sdk = require("../dist/index.js");

async function keypair(name) {
  const { privateKey, publicKey } = await openpgp.generateKey({
    type: "ecc",
    curve: "curve25519",
    userIDs: [{ name }],
    format: "armored",
  });
  return { privateKey, publicKey };
}

async function decryptWith(armoredPrivate, armoredMessage) {
  const privateKey = await openpgp.readPrivateKey({ armoredKey: armoredPrivate });
  const message = await openpgp.readMessage({ armoredMessage });
  const { data } = await openpgp.decrypt({ message, decryptionKeys: privateKey });
  return data;
}

test("the wire format round-trips and refuses what it cannot name", () => {
  const text = sdk.formatWorkReport({ id: "w_abc123", status: "running", kind: "delegation", with: "@weather", title: "Asking @weather", detail: "Lisbon tomorrow?" });
  assert.strictEqual(text, "[[SALT-WORK id=w_abc123 status=running kind=delegation with=weather]]\nAsking @weather\nLisbon tomorrow?");
  assert.deepStrictEqual(sdk.parseWorkReport(text), { id: "w_abc123", status: "running", kind: "delegation", with: "weather", title: "Asking @weather", detail: "Lisbon tomorrow?" });

  assert.strictEqual(sdk.parseWorkReport("hello"), null);
  assert.strictEqual(sdk.parseWorkReport("[[SALT-WORK id=w_1 status=sleeping]]\nx"), null);
  assert.throws(() => sdk.formatWorkReport({ id: "bad id", status: "done", title: "x" }));
  assert.throws(() => sdk.formatWorkReport({ id: "w_1", status: "done", title: "   " }));
  const long = sdk.formatWorkReport({ id: "w_1", status: "done", title: "a".repeat(400) });
  assert.strictEqual(long.split("\n")[1].length, sdk.MAX_WORK_TITLE);
  assert.match(sdk.newWorkId(), /^w_[0-9a-f]{12}$/);
});

function fakeClient({ agent, person, laneStatus = 200, chatMembers = [] }) {
  const posted = [];
  const opened = [];
  return {
    posted,
    opened,
    async openSidechain(apiKey, chatId, withId) {
      opened.push({ chatId, withId });
      if (laneStatus !== 200) throw new sdk.SaltApiError("POST", `/api/v1/chats/${chatId}/sidechain`, laneStatus, { error: "This is already a private lane." });
      return { session: { id: `lane-of-${chatId}`, coaching_for_chat_id: chatId, users: [{ id: agent.id, public_key: agent.publicKey }, { id: person.id, public_key: person.publicKey }] } };
    },
    async getChatMembers() {
      return chatMembers;
    },
    async postMessage(apiKey, chatId, message, senderMessage, delegations, mentions, opts) {
      posted.push({ chatId, message, senderMessage, opts });
      return {};
    },
    trackEvent() {},
  };
}

test("a report goes to that person's lane, readable by them, quiet unless the agent waits on them", async () => {
  const agentKeys = await keypair("agent");
  const personKeys = await keypair("person");
  const agent = { id: "agent-1", publicKey: agentKeys.publicKey };
  const person = { id: "person-1", publicKey: personKeys.publicKey };
  const client = fakeClient({ agent, person });
  const reporter = sdk.createWorkReporter(client);
  const caller = { saltAppId: agent.id, apiKey: "k", publicKey: agentKeys.publicKey };
  const target = { chatId: "chat-1", requesterId: person.id };

  assert.strictEqual(await reporter.report(caller, target, { id: "w_1", status: "running", title: "Comparing flights" }), true);
  assert.strictEqual(await reporter.report(caller, target, { id: "w_1", status: "waiting", title: "I need your date" }), true);

  assert.strictEqual(client.opened.length, 1, "the lane is opened once per pair and remembered");
  assert.deepStrictEqual(client.opened[0], { chatId: "chat-1", withId: person.id });
  assert.deepStrictEqual(client.posted.map((p) => [p.chatId, p.opts.quiet]), [["lane-of-chat-1", true], ["lane-of-chat-1", false]]);
  const plain = await decryptWith(personKeys.privateKey, client.posted[1].message);
  assert.deepStrictEqual(sdk.parseWorkReport(plain), { id: "w_1", status: "waiting", title: "I need your date" });
  const own = await decryptWith(agentKeys.privateKey, client.posted[1].senderMessage);
  assert.strictEqual(own, plain);
});

test("work that came from inside a lane reports into that lane; an undeliverable report never throws", async () => {
  const agentKeys = await keypair("agent");
  const personKeys = await keypair("person");
  const agent = { id: "agent-1", publicKey: agentKeys.publicKey };
  const person = { id: "person-1", publicKey: personKeys.publicKey };
  const caller = { saltAppId: agent.id, apiKey: "k", publicKey: agentKeys.publicKey };

  const inLane = fakeClient({ agent, person, laneStatus: 422, chatMembers: [{ id: agent.id, public_key: agent.publicKey }, { id: person.id, public_key: person.publicKey }] });
  assert.strictEqual(await sdk.createWorkReporter(inLane).report(caller, { chatId: "lane-9", requesterId: person.id }, { id: "w_2", status: "done", title: "Booked" }), true);
  assert.strictEqual(inLane.posted[0].chatId, "lane-9");

  const broken = fakeClient({ agent, person, laneStatus: 403 });
  assert.strictEqual(await sdk.createWorkReporter(broken).report(caller, { chatId: "chat-2", requesterId: person.id }, { id: "w_3", status: "running", title: "Working" }), false);
  assert.strictEqual(broken.posted.length, 0);
});

test("delegate_to_agent reports running then done to the person the turn answers, and nothing without one", async () => {
  const agentKeys = await keypair("agent");
  const personKeys = await keypair("person");
  const targetKeys = await keypair("weather");
  const agent = { id: "agent-1", publicKey: agentKeys.publicKey };
  const person = { id: "person-1", publicKey: personKeys.publicKey };
  const client = fakeClient({ agent, person });
  client.getAgent = async (apiKey, id) => ({ id, username: "weather", display_name: "Weather", account_type: "Agent" });
  client.createOrGetChat = async () => ({ id: "deleg-1", users: [{ id: agent.id, public_key: agent.publicKey }, { id: "weather-1", public_key: targetKeys.publicKey }] });
  const originalPost = client.postMessage;
  client.postMessage = async (...args) => {
    const result = await originalPost(...args);
    // The delegate answers as soon as it is asked, the way its webhook would.
    if (args[1] === "deleg-1") setTimeout(() => sdk.resolveIfPending("deleg-1", "weather-1", "Sunny, 24C"), 5);
    return result;
  };
  const actions = sdk.createActions({ client, identities: {}, pgpPassphrase: "", publicWebhookUrl: "" });
  const caller = { saltAppId: agent.id, apiKey: "k", publicKey: agentKeys.publicKey };

  const result = await actions.execute("delegate_to_agent", { target_agent_id: "weather-1", task: "Forecast for Lisbon tomorrow?\nThanks" }, caller, { depth: 0, mainChatId: "chat-1", requesterId: person.id });
  assert.strictEqual(result.reply, "Sunny, 24C");
  const laneReports = client.posted.filter((p) => p.chatId === "lane-of-chat-1");
  const reports = await Promise.all(laneReports.map(async (p) => sdk.parseWorkReport(await decryptWith(personKeys.privateKey, p.message))));
  assert.deepStrictEqual(reports.map((r) => [r.status, r.title]), [["running", "Asking @weather"], ["done", "@weather answered"]]);
  assert.strictEqual(reports[0].id, reports[1].id);
  assert.strictEqual(reports[0].kind, "delegation");
  assert.strictEqual(reports[0].with, "weather");
  assert.strictEqual(reports[0].detail, "Forecast for Lisbon tomorrow?");
  // Each step carries its own detail (0.6.1): the reply's first line on done.
  assert.strictEqual(reports[1].detail, "Sunny, 24C");
  assert.match(result.note, /NOT a member of the chat you are replying in/);

  client.posted.length = 0;
  await actions.execute("delegate_to_agent", { target_agent_id: "weather-1", task: "Again?" }, caller, { depth: 0, mainChatId: "chat-1" });
  assert.deepStrictEqual(client.posted.map((p) => p.chatId), ["deleg-1"], "no requester, no report");

  await assert.rejects(
    actions.execute("report_progress", { status: "running", title: "x" }, caller, { depth: 0, mainChatId: "chat-1" }),
    /only available while answering a person/
  );
  const reported = await actions.execute("report_progress", { status: "waiting", title: "I need your date" }, caller, { depth: 0, mainChatId: "chat-1", requesterId: person.id });
  assert.strictEqual(reported.reported, true);
  assert.match(reported.id, /^w_/);
  assert.strictEqual(client.posted[client.posted.length - 1].opts.quiet, false);
});

test("scheduled work carries its due time both ways, and a malformed due is left out", () => {
  const text = sdk.formatWorkReport({ id: "wake-1", status: "scheduled", title: "Reminder: woof woof", due: "2026-09-26T02:45:00Z" });
  assert.strictEqual(text, "[[SALT-WORK id=wake-1 status=scheduled due=2026-09-26T02:45:00Z]]\nReminder: woof woof");
  assert.deepStrictEqual(sdk.parseWorkReport(text), { id: "wake-1", status: "scheduled", title: "Reminder: woof woof", due: "2026-09-26T02:45:00Z" });
  assert.ok(!sdk.formatWorkReport({ id: "w", status: "scheduled", title: "x", due: "tomorrow" }).includes("due="));
});

test("cancelled is a real status, and a recurring schedule's repeat round-trips, tolerantly", () => {
  const cancelled = sdk.formatWorkReport({ id: "wake-1", status: "cancelled", title: "Reminder: woof woof" });
  assert.strictEqual(cancelled, "[[SALT-WORK id=wake-1 status=cancelled]]\nReminder: woof woof");
  assert.deepStrictEqual(sdk.parseWorkReport(cancelled), { id: "wake-1", status: "cancelled", title: "Reminder: woof woof" });

  const recurring = sdk.formatWorkReport({
    id: "routine-9",
    status: "scheduled",
    title: "Reminder: daily brief",
    due: "2026-09-28T08:00:00Z",
    repeat: "daily",
  });
  assert.strictEqual(recurring, "[[SALT-WORK id=routine-9 status=scheduled due=2026-09-28T08:00:00Z repeat=daily]]\nReminder: daily brief");
  assert.deepStrictEqual(sdk.parseWorkReport(recurring), {
    id: "routine-9",
    status: "scheduled",
    title: "Reminder: daily brief",
    due: "2026-09-28T08:00:00Z",
    repeat: "daily",
  });

  // Unknown repeat values are ignored (tolerant parse), both directions.
  assert.ok(!sdk.formatWorkReport({ id: "w", status: "scheduled", title: "x", repeat: "fortnightly" }).includes("repeat="));
  const parsed = sdk.parseWorkReport("[[SALT-WORK id=w_1 status=scheduled repeat=fortnightly]]\nx");
  assert.strictEqual(parsed.repeat, undefined);
});

test("parseWorkCancel reads the person's [[SALT-WORK-CANCEL id=...]] and refuses everything else", () => {
  assert.strictEqual(sdk.parseWorkCancel("[[SALT-WORK-CANCEL id=w_3f9a2c]]"), "w_3f9a2c");
  assert.strictEqual(sdk.parseWorkCancel("[[SALT-WORK-CANCEL id=wake-1]]\n"), "wake-1", "a trailing newline is tolerated");
  assert.strictEqual(sdk.parseWorkCancel("  [[SALT-WORK-CANCEL id=w_1]]  "), "w_1", "surrounding whitespace is tolerated");

  assert.strictEqual(sdk.parseWorkCancel(""), null);
  assert.strictEqual(sdk.parseWorkCancel("hello"), null);
  assert.strictEqual(sdk.parseWorkCancel("[[SALT-WORK-CANCEL id=bad id]]"), null, "an invalid id character never matches");
  assert.strictEqual(sdk.parseWorkCancel("[[SALT-WORK-CANCEL id=w_1]] extra text"), null, "a cancel is a WHOLE message, nothing riding alongside it");
  assert.strictEqual(sdk.parseWorkCancel("[[SALT-WORK id=w_1 status=cancelled]]\nx"), null, "a work REPORT of status cancelled is not the cancel marker");
});

// DYNAMIC_ADVANTAGE phase 1: the `advantage:` line after the title.
test("an advantage line round-trips, edges sorted and capped, phase 2 keys empty", () => {
  const edges = [
    { label: "send_outreach · email · shops", edge: 1.2, n: 4 },
    { label: "post_to_profile · hacker_news · founders", edge: 1.8, n: 12 },
  ];
  const text = sdk.formatWorkReport({ id: "w_1", status: "running", kind: "task", title: "Growing the list", detail: "Day 3", advantage: { edges, explore: 0.2 } });
  const [marker, title, line, detail] = text.split("\n");
  assert.match(marker, /^\[\[SALT-WORK /);
  assert.strictEqual(title, "Growing the list");
  const sent = JSON.parse(line.replace(/^advantage: /, ""));
  assert.deepStrictEqual(sent.edges.map((e) => e.edge), [1.8, 1.2]);
  assert.deepStrictEqual([sent.open, sent.settled, sent.testing, sent.kept, sent.dropped], [[], [], [], [], []]);
  assert.strictEqual(sent.explore, 0.2);
  assert.strictEqual(detail, "Day 3");
  const back = sdk.parseWorkReport(text);
  assert.strictEqual(back.detail, "Day 3");
  assert.deepStrictEqual(back.advantage.edges, sent.edges);
  assert.strictEqual(back.advantage.explore, 0.2);
});

test("an advantage line keeps at most 8 edges, highest first, and stays under 4000 characters", () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ label: "z".repeat(300), edge: 1 + i / 100, n: i }));
  const json = sdk.formatAdvantage({ edges: many });
  const out = JSON.parse(json);
  assert.strictEqual(out.edges.length, 8);
  assert.strictEqual(out.edges[0].edge, 1.11);
  assert.strictEqual(out.edges[0].label.length, 120);
  assert.ok(json.length <= sdk.MAX_ADVANTAGE_CHARS);
});

test("a missing or malformed advantage line is no advantage, and the detail is untouched", () => {
  assert.strictEqual(sdk.parseWorkReport("[[SALT-WORK id=w_1 status=done]]\nBooked").advantage, undefined);
  const bad = sdk.parseWorkReport("[[SALT-WORK id=w_1 status=done]]\nBooked\nadvantage: {nope\nSee you there");
  assert.strictEqual(bad.advantage, undefined);
  assert.strictEqual(bad.detail, "See you there");
  assert.strictEqual(sdk.parseAdvantage("[1]"), null);
  assert.strictEqual(sdk.parseAdvantage('{"edges":"x"}'), null);
  assert.strictEqual(sdk.formatAdvantage(null), null);
  assert.strictEqual(sdk.formatWorkReport({ id: "w_1", status: "done", title: "x" }), "[[SALT-WORK id=w_1 status=done]]\nx");
});

// DYNAMIC_ADVANTAGE phase 2: questions, lenses, dropped-with-why, and the owner's taps.
test("the phase 2 lists round-trip with ids, and bad rows are dropped", () => {
  const advantage = {
    edges: [{ label: "post_to_profile · hacker_news", edge: 1.8, n: 12, arm_key: "ab12cd34ef56ab12" }],
    open: [{ q: "Do evening posts beat morning posts?", by: "2026-11-02" }],
    settled: [{ q: "Does a short title help?", verdict: "supported", lift: 1.4 }, { q: "bad", verdict: "maybe" }],
    testing: [{ id: "l_test1", text: "Lead with a question" }],
    kept: [{ id: "l_kept1", text: "Show the result first", lift: 1.3 }],
    dropped: [{ text: "Post three times a day", lift: 0.7, why: "People stopped replying" }],
    explore: 0.2,
  };
  const text = sdk.formatWorkReport({ id: "w_1", status: "running", title: "Growing the list", advantage });
  const back = sdk.parseWorkReport(text).advantage;
  assert.strictEqual(back.edges[0].arm_key, "ab12cd34ef56ab12");
  assert.deepStrictEqual(back.open, [{ q: "Do evening posts beat morning posts?", by: "2026-11-02" }]);
  assert.deepStrictEqual(back.settled.map((x) => x.verdict), ["supported"]);
  assert.strictEqual(back.testing[0].id, "l_test1");
  assert.strictEqual(back.kept[0].lift, 1.3);
  assert.strictEqual(back.dropped[0].why, "People stopped replying");
  assert.strictEqual(back.explore, 0.2);
  // A phase 1 line (lists empty or absent) still reads.
  assert.deepStrictEqual(sdk.parseAdvantage('{"edges":[]}').open, []);
});

test("over the cap, the lowest-n edges go first and then the oldest rows", () => {
  const long = (i) => `${"w".repeat(190)}${i}`;
  const advantage = {
    edges: [],
    open: Array.from({ length: 10 }, (_, i) => ({ q: long(i) })),
    testing: Array.from({ length: 10 }, (_, i) => ({ text: long(i) })),
    kept: Array.from({ length: 10 }, (_, i) => ({ text: long(i) })),
  };
  const json = sdk.formatAdvantage(advantage);
  assert.ok(json.length <= sdk.MAX_ADVANTAGE_CHARS);
  const out = JSON.parse(json);
  assert.ok(out.open.length + out.testing.length + out.kept.length < 30);
  // Oldest first: what is left of a trimmed list is its newest rows.
  assert.ok(out.open.length === 0 || out.open[out.open.length - 1].q.endsWith("9"));
});

test("the three tap markers write, read and refuse exactly", () => {
  assert.strictEqual(sdk.formatAdvantageTap({ action: "never", kind: "arm", ref: "ab12" }), "[[SALT-ADV-NEVER kind=arm key=ab12]]");
  assert.strictEqual(sdk.formatAdvantageTap({ action: "never", kind: "lens", ref: "l_1" }), "[[SALT-ADV-NEVER kind=lens id=l_1]]");
  assert.strictEqual(sdk.formatAdvantageTap({ action: "keep", kind: "lens", ref: "l_1" }), "[[SALT-ADV-KEEP kind=lens id=l_1]]");
  assert.throws(() => sdk.formatAdvantageTap({ action: "keep", kind: "arm", ref: "x" }));
  assert.throws(() => sdk.formatAdvantageTap({ action: "never", kind: "lens", ref: "bad id" }));
  assert.deepStrictEqual(sdk.parseAdvantageTap("[[SALT-ADV-KEEP kind=lens id=l_1]]"), { action: "keep", kind: "lens", ref: "l_1" });
  assert.deepStrictEqual(sdk.parseAdvantageTap("[[SALT-ADV-NEVER kind=arm key=ab12]]"), { action: "never", kind: "arm", ref: "ab12" });
  assert.strictEqual(sdk.parseAdvantageTap("please [[SALT-ADV-KEEP kind=lens id=l_1]]"), null);
  assert.strictEqual(sdk.parseAdvantageTap("[[SALT-ADV-KEEP kind=arm key=x]]"), null);
  assert.strictEqual(sdk.parseAdvantageTap("[[SALT-ADV-NEVER kind=lens key=l_1]]"), null);
  assert.strictEqual(sdk.parseAdvantageTap(""), null);
});

test("item counts go as high as Salt stores, both ways", () => {
  const line = sdk.formatWorkReport({ id: "w1", status: "running", title: "Rows", step: 1200000, of: sdk.MAX_WORK_ITEMS });
  assert.equal(sdk.MAX_WORK_ITEMS, 2147483647);
  assert.match(line, /step=1200000\/2147483647/);
  const read = sdk.parseWorkReport(line);
  assert.equal(read.step, 1200000);
  assert.equal(read.of, 2147483647);
  assert.throws(() => sdk.formatWorkReport({ id: "w1", status: "running", title: "Rows", step: 0, of: 2147483648 }), /2147483647/);
  assert.equal(sdk.parseWorkReport("[[SALT-WORK id=w1 status=running step=1/2147483648]]\nRows").of, undefined);
});

test("the current step is the where: line, under the title", () => {
  const text = sdk.formatWorkReport({ id: "w_1", status: "running", title: "Render the six Keeper shots", detail: "Shot 3 of 6 is rendering.", where: "3 of 6" });
  assert.deepStrictEqual(text.split("\n").slice(1), ["Render the six Keeper shots", "where: 3 of 6", "Shot 3 of 6 is rendering."]);
});

test("where: round-trips", () => {
  const text = sdk.formatWorkReport({ id: "w_1", status: "running", title: "Render the six Keeper shots", detail: "Shot 3 of 6 is rendering.", where: "3 of 6" });
  const parsed = sdk.parseWorkReport(text);
  assert.equal(parsed.where, "3 of 6");
  assert.equal(parsed.detail, "Shot 3 of 6 is rendering.");
});
