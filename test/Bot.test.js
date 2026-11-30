// Drives Bot's button and message handlers with fake Discord objects, a real
// SessionManager on a temporary sessions folder, and a stub narration service.
// The Discord client is constructed but never logged in, and no AI service is
// called.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { Events } = require('discord.js');
const Bot = require('../src/Bot');
const SessionManager = require('../src/SessionManager');

const BOT_ID = '999';
const USER_ID = '42';

function makeSession(n) {
  return {
    session: {
      session_id: `session-${USER_ID}-${n}`,
      user_id: USER_ID,
      story_id: 'the-herbalists-choice',
      status: 'active',
      turn_count: 0,
      started_at: new Date(2024, 0, n).toISOString(),
    },
    story: { flags: {} },
    choice_history: [],
  };
}

/**
 * Builds a Bot over a temporary sessions folder. `delays` maps a reader action
 * to how long its fake AI call takes, so tests can make replies finish out of
 * order.
 */
async function makeBot(t, { sessions = [1], delays = {}, status = 'active', noBlock = [], endConditionsMet = false, typesafeApiKey = null, jevTimeoutMs } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'narrator-bot-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const n of sessions) {
    const session = makeSession(n);
    session.session.status = status;
    await fs.writeFile(path.join(dir, `session-${USER_ID}-${n}.json`), JSON.stringify(session), 'utf8');
  }

  await fs.writeFile(path.join(dir, 'session-template.json'), JSON.stringify(makeSession(0)), 'utf8');

  const storyManager = { getStory: () => ({ title: 'The Herbalist\'s Choice', openingAction: 'OPENING', config: {} }) };
  const sessionManager = new SessionManager(dir, storyManager);
  const prompted = [];
  const recordedEndings = [];
  const narrationService = {
    buildPrompt: (session, action) => {
      prompted.push({ sessionId: session.session.session_id, action });
      return { action };
    },
    callLLM: async ({ action }) => {
      await new Promise(resolve => setTimeout(resolve, delays[action] || 0));
      return action;
    },
    // Actions listed in `noBlock` get a reply with no state block, like a
    // healthcheck or clarification reply.
    parseResponse: (response) => ({ narration: `You: ${response}`, stateUpdate: noBlock.includes(response) ? null : {} }),
    applyStateUpdates: (session, stateUpdate, narration, action) => {
      session.session.turn_count += 1;
      session.choice_history.push(action);
    },
    evaluateEndConditions: () => endConditionsMet,
    recordEnding: (session) => { recordedEndings.push(session.session.session_id); },
  };
  const discordUI = { splitMessage: (text) => [text] };

  const bot = new Bot({ storyManager, sessionManager, narrationService, discordUI, typesafeApiKey, jevTimeoutMs });
  bot.client.user = { id: BOT_ID };

  const warnings = [];
  t.mock.method(console, 'warn', (...args) => {
    warnings.push(args.map(part => String(part)).join(' '));
  });

  const readSaved = async (n) => JSON.parse(await fs.readFile(path.join(dir, `session-${USER_ID}-${n}.json`), 'utf8'));
  return { bot, dir, prompted, readSaved, warnings, recordedEndings };
}

const CLARIFICATIONS = [
  'The Narrator pauses, quill hovering over the page. \'Sorry, I didn\'t quite catch that. What did you want to do?\'',
  'The story holds its breath. \'Give me that again — what\'s your move?\'',
  'The Narrator tilts their head. \'I want to make sure I got that right. What are you doing?\'',
  'The Narrator looks up from their notes. \'I didn\'t understand that. What action do you want to take?\''
];

function mockFetch(t, handler) {
  const calls = [];
  t.mock.method(global, 'fetch', async (url, opts) => {
    const body = opts && opts.body ? JSON.parse(opts.body) : null;
    const call = { url, opts, body };
    calls.push(call);
    return handler(call);
  });
  return calls;
}

function jevResult(noul) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      model: 'jev-1.14.0',
      answers: { is_junk: { type: 'noul', noul } },
    }),
    text: async () => '',
  };
}

function fakeMessage(action) {
  const replies = [];
  return {
    replies,
    author: { bot: false, id: USER_ID, username: 'reader' },
    guild: {},
    mentions: { has: (id) => id === BOT_ID },
    content: `<@${BOT_ID}> ${action}`,
    react: async () => {},
    channel: { sendTyping: async () => {} },
    reply: async (text) => { replies.push(text); },
  };
}

function fakeButton(customId) {
  const button = {
    customId,
    user: { id: USER_ID, username: 'reader' },
    edits: [],
    followUps: [],
    reply: async () => {},
    update: async () => {},
    deferUpdate: async () => {},
    editReply: async (content) => { button.edits.push(content); },
    followUp: async (content) => { button.followUps.push(content); },
    channel: { send: async () => {} },
  };
  return button;
}

test('continuing a previous session sends later messages to that session', async (t) => {
  const { bot, prompted, readSaved } = await makeBot(t, { sessions: [1, 2] });

  await bot.handleButtonInteraction(fakeButton('load_session_1'));
  await bot.handleMessage(fakeMessage('I open the door'));
  await bot.handleMessage(fakeMessage('I step inside'));

  assert.deepStrictEqual(prompted.map(p => p.sessionId), ['session-42-1', 'session-42-1']);
  assert.strictEqual((await readSaved(1)).session.turn_count, 2);
  assert.strictEqual((await readSaved(2)).session.turn_count, 0, 'the newest session is left alone');
});

// Completed and concluding use two saves of the same status. Without the
// pointer, the newest save would be chosen, so those tests can see that
// loading selected session 1.
function loadUpdateContent(status, sessionNumber, startedAt, closing) {
  const started = new Date(startedAt).toLocaleDateString();
  return `📚 **The Herbalist's Choice** — Session ${sessionNumber}\n\nStatus: ${status}\nTurns: 0\nStarted: ${started}\n\n---\n\n${closing}`;
}

async function loadSession(bot, customId) {
  const button = fakeButton(customId);
  const updates = [];
  button.update = async (payload) => { updates.push(payload); };
  await bot.handleButtonInteraction(button);
  return updates;
}

test('loading a completed session says the story is already finished', async (t) => {
  const { bot, readSaved } = await makeBot(t, { sessions: [1, 2], status: 'completed' });
  const saved = await readSaved(1);

  const updates = await loadSession(bot, 'load_session_1');

  assert.strictEqual(updates.length, 1);
  assert.strictEqual(updates[0].content, loadUpdateContent(
    'completed',
    1,
    saved.session.started_at,
    'This story has already been completed. Use `/restart` to play again!'
  ));
  assert.doesNotMatch(updates[0].content, /To continue/);
  assert.match(updates[0].content, /completed/);
  assert.match(updates[0].content, /\/restart/);
  assert.deepStrictEqual(updates[0].embeds, []);
  assert.deepStrictEqual(updates[0].components, []);
  assert.strictEqual(await bot.sessionManager.getActiveSessionNumber(USER_ID), 1);
});

test('loading a concluding session asks for the last action', async (t) => {
  const { bot, readSaved } = await makeBot(t, { sessions: [1, 2], status: 'concluding' });
  const saved = await readSaved(1);

  const updates = await loadSession(bot, 'load_session_1');

  assert.strictEqual(updates.length, 1);
  assert.strictEqual(updates[0].content, loadUpdateContent(
    'concluding',
    1,
    saved.session.started_at,
    'Your story is in its final turn. @mention me with your last action to see the ending.'
  ));
  assert.match(updates[0].content, /final turn/);
  assert.match(updates[0].content, /last action to see the ending/);
  assert.doesNotMatch(updates[0].content.split('\n\n---\n\n')[1], /—/);
  assert.deepStrictEqual(updates[0].embeds, []);
  assert.deepStrictEqual(updates[0].components, []);
  assert.strictEqual(await bot.sessionManager.getActiveSessionNumber(USER_ID), 1);
});

test('loading an active session still says to continue', async (t) => {
  const { bot, readSaved } = await makeBot(t, { sessions: [1, 2], status: 'active' });
  const saved = await readSaved(1);

  const updates = await loadSession(bot, 'load_session_1');

  assert.strictEqual(updates.length, 1);
  assert.match(updates[0].content, /To continue, @mention me with your next action\./);
  assert.strictEqual(updates[0].content, loadUpdateContent(
    'active',
    1,
    saved.session.started_at,
    'To continue, @mention me with your next action.'
  ));
  assert.deepStrictEqual(updates[0].embeds, []);
  assert.deepStrictEqual(updates[0].components, []);
});

test('two quick messages from the same reader both reach the save', async (t) => {
  // The first reply is slower than the second, so without one-at-a-time turns
  // both start from turn 0 and the first save overwrites the second.
  const { bot, readSaved } = await makeBot(t, { delays: { 'I open the door': 50, 'I step inside': 0 } });

  await Promise.all([
    bot.handleMessage(fakeMessage('I open the door')),
    bot.handleMessage(fakeMessage('I step inside')),
  ]);

  const saved = await readSaved(1);
  assert.strictEqual(saved.session.turn_count, 2);
  assert.deepStrictEqual(saved.choice_history, ['I open the door', 'I step inside']);
});

test('one reader\'s slow turn does not hold up another reader', async (t) => {
  const { bot, dir, readSaved } = await makeBot(t, { delays: { 'I open the door': 200 } });
  const other = makeSession(1);
  other.session.session_id = 'session-7-1';
  other.session.user_id = '7';
  await fs.writeFile(path.join(dir, 'session-7-1.json'), JSON.stringify(other), 'utf8');

  const otherMessage = fakeMessage('I wave');
  otherMessage.author = { bot: false, id: '7', username: 'other' };

  const slow = bot.handleMessage(fakeMessage('I open the door'));
  const started = Date.now();
  await bot.handleMessage(otherMessage);
  assert.ok(Date.now() - started < 150, 'the other reader was not queued behind the slow turn');
  await slow;
  assert.strictEqual((await readSaved(1)).session.turn_count, 1);
});

test('a message sent while the opening scene is generating waits for it and both are saved', async (t) => {
  const { bot, readSaved } = await makeBot(t, { sessions: [], delays: { OPENING: 50 } });
  const button = fakeButton('start_story_the-herbalists-choice');

  const opening = bot.handleButtonInteraction(button);
  // Let the session be created and the opening start before the reader speaks.
  await new Promise(resolve => setTimeout(resolve, 10));
  await Promise.all([opening, bot.handleMessage(fakeMessage('I look around'))]);

  const saved = await readSaved(1);
  assert.deepStrictEqual(saved.choice_history, ['OPENING', 'I look around']);
  assert.strictEqual(saved.session.turn_count, 2);
});

test('a message sent before the reader switches session stays with the session it was sent to', async (t) => {
  // Message A is slow. Message B arrives while A is still playing, so it waits
  // in the queue. The reader then switches to session 2 before B's turn starts.
  const { bot, prompted, readSaved } = await makeBot(t, { sessions: [1, 2], delays: { 'I open the door': 50 } });
  await bot.sessionManager.setActiveSession(USER_ID, 1);

  const a = bot.handleMessage(fakeMessage('I open the door'));
  await new Promise(resolve => setTimeout(resolve, 10));
  const b = bot.handleMessage(fakeMessage('I step inside'));
  await new Promise(resolve => setTimeout(resolve, 10));
  await bot.handleButtonInteraction(fakeButton('load_session_2'));
  await Promise.all([a, b]);

  assert.deepStrictEqual(prompted.map(p => [p.action, p.sessionId]), [
    ['I open the door', 'session-42-1'],
    ['I step inside', 'session-42-1'],
  ]);
  assert.deepStrictEqual((await readSaved(1)).choice_history, ['I open the door', 'I step inside']);
  assert.deepStrictEqual((await readSaved(2)).choice_history, []);

  // Messages sent after the switch go to session 2.
  await bot.handleMessage(fakeMessage('I wave'));
  assert.deepStrictEqual((await readSaved(2)).choice_history, ['I wave']);
});

test('messages from one reader are played in the order they arrived', async (t) => {
  const { bot, readSaved } = await makeBot(t);
  const actions = ['one', 'two', 'three', 'four', 'five'].map(w => `I count ${w}`);

  await Promise.all(actions.map(action => bot.handleMessage(fakeMessage(action))));

  assert.deepStrictEqual((await readSaved(1)).choice_history, actions);
});

// Discord answers each call after a short delay, as a real API call would.
function slowDiscord(button, ms) {
  for (const name of ['update', 'deferUpdate', 'editReply']) {
    const original = button[name];
    button[name] = async (...args) => {
      await new Promise(resolve => setTimeout(resolve, ms));
      return original(...args);
    };
  }
  return button;
}

test('a message sent just after clicking new game is played after the opening, in the new game', async (t) => {
  const { bot, prompted, readSaved } = await makeBot(t, { sessions: [1] });
  await bot.sessionManager.setActiveSession(USER_ID, 1);

  const opening = bot.handleButtonInteraction(slowDiscord(fakeButton('start_story_the-herbalists-choice'), 30));
  await new Promise(resolve => setTimeout(resolve, 10));
  await Promise.all([opening, bot.handleMessage(fakeMessage('I look around'))]);

  assert.deepStrictEqual(prompted.map(p => [p.action, p.sessionId]), [
    ['OPENING', 'session-42-2'],
    ['I look around', 'session-42-2'],
  ]);
  assert.deepStrictEqual((await readSaved(2)).choice_history, ['OPENING', 'I look around']);
  assert.deepStrictEqual((await readSaved(1)).choice_history, []);
});

test('double-clicking new game creates two games with different session numbers', async (t) => {
  const { bot, prompted, readSaved } = await makeBot(t, { sessions: [] });
  const first = fakeButton('start_story_the-herbalists-choice');
  const second = fakeButton('start_story_the-herbalists-choice');

  await Promise.all([bot.handleButtonInteraction(first), bot.handleButtonInteraction(second)]);

  assert.deepStrictEqual(prompted.map(p => p.sessionId), ['session-42-1', 'session-42-2']);
  assert.deepStrictEqual((await readSaved(1)).choice_history, ['OPENING']);
  assert.deepStrictEqual((await readSaved(2)).choice_history, ['OPENING']);
  assert.match(first.edits[0].content, /Session 1\b/);
  assert.match(second.edits[0].content, /Session 2\b/);
  assert.strictEqual(bot.pendingNewGames.size, 0);
});

test('a new game started behind a slow turn acknowledges the click straight away', async (t) => {
  const { bot } = await makeBot(t, { sessions: [1], delays: { 'I open the door': 100 } });
  const button = fakeButton('start_story_the-herbalists-choice');
  let acknowledgedAt = null;
  button.deferUpdate = async () => { acknowledgedAt = Date.now(); };

  const slow = bot.handleMessage(fakeMessage('I open the door'));
  await new Promise(resolve => setTimeout(resolve, 10));
  const clickedAt = Date.now();
  await Promise.all([slow, bot.handleButtonInteraction(button)]);

  assert.ok(acknowledgedAt !== null && acknowledgedAt - clickedAt < 50, 'the click was acknowledged before the queue freed up');
});

test('a message the bot cannot read gets a canned clarification and leaves the session alone', async (t) => {
  const { bot, prompted, dir } = await makeBot(t);
  const file = path.join(dir, `session-${USER_ID}-1.json`);
  const before = await fs.readFile(file, 'utf8');
  const message = fakeMessage('asdfghjkl');

  await bot.handleMessage(message);

  assert.strictEqual(prompted.length, 0);
  assert.strictEqual(message.replies.length, 1);
  assert.strictEqual(await fs.readFile(file, 'utf8'), before);
});

// --- The final turn ------------------------------------------------------------

test('a healthcheck reply on the final turn keeps the story concluding', async (t) => {
  const { bot, readSaved, recordedEndings } = await makeBot(t, { status: 'concluding', noBlock: ['you there?'], endConditionsMet: true });
  const message = fakeMessage('you there?');

  await bot.handleMessage(message);

  assert.deepStrictEqual(message.replies, ['You: you there?']);
  assert.strictEqual((await readSaved(1)).session.status, 'concluding');
  assert.deepStrictEqual(recordedEndings, []);
});

test('a story turn on the final turn completes the story', async (t) => {
  const { bot, readSaved } = await makeBot(t, { status: 'concluding', endConditionsMet: true });

  await bot.handleMessage(fakeMessage('I sit with Elara'));

  assert.strictEqual((await readSaved(1)).session.status, 'completed');
});

test('the story waits through a healthcheck, then ends on the next real action', async (t) => {
  const { bot, readSaved } = await makeBot(t, { status: 'concluding', noBlock: ['you there?'], endConditionsMet: true });

  await bot.handleMessage(fakeMessage('you there?'));
  assert.strictEqual((await readSaved(1)).session.status, 'concluding');

  await bot.handleMessage(fakeMessage('I sit with Elara'));
  assert.strictEqual((await readSaved(1)).session.status, 'completed');
});

test('an active story moves to concluding once the end conditions are met', async (t) => {
  const { bot, readSaved, recordedEndings } = await makeBot(t, { endConditionsMet: true });

  await bot.handleMessage(fakeMessage('I give Elara the tea'));

  assert.strictEqual((await readSaved(1)).session.status, 'concluding');
  assert.deepStrictEqual(recordedEndings, ['session-42-1']);
});

test('a new game uses the display name, then the global name, then the username', async (t) => {
  const { bot, readSaved } = await makeBot(t, { sessions: [] });

  const withDisplay = fakeButton('start_story_the-herbalists-choice');
  withDisplay.member = { displayName: 'Guild Wren' };
  withDisplay.user = { id: USER_ID, globalName: 'Global Wren', username: 'reader' };

  const directMessage = fakeButton('start_story_the-herbalists-choice');
  directMessage.member = null;
  directMessage.user = { id: USER_ID, globalName: 'Global Wren', username: 'reader' };

  const usernameOnly = fakeButton('start_story_the-herbalists-choice');
  delete usernameOnly.member;
  usernameOnly.user = { id: USER_ID, username: 'reader' };

  const emptyDisplay = fakeButton('start_story_the-herbalists-choice');
  emptyDisplay.member = { displayName: '' };
  emptyDisplay.user = { id: USER_ID, globalName: 'Global Wren', username: 'reader' };

  await bot.handleButtonInteraction(withDisplay);
  await bot.handleButtonInteraction(directMessage);
  await bot.handleButtonInteraction(usernameOnly);
  await bot.handleButtonInteraction(emptyDisplay);

  const names = [];
  for (const n of [1, 2, 3, 4]) {
    const saved = await readSaved(n);
    names.push([saved.session.reader_name, saved.reader.name]);
  }
  assert.deepStrictEqual(names, [
    ['Guild Wren', 'Guild Wren'],
    ['Global Wren', 'Global Wren'],
    ['reader', 'reader'],
    ['Global Wren', 'Global Wren'],
  ]);
});

test('a whitespace display name falls through to the global name', async (t) => {
  const { bot, readSaved } = await makeBot(t, { sessions: [] });

  const button = fakeButton('start_story_the-herbalists-choice');
  button.member = { displayName: '   ' };
  button.user = { id: USER_ID, globalName: 'Global Wren', username: 'reader' };

  await bot.handleButtonInteraction(button);

  const saved = await readSaved(1);
  assert.deepStrictEqual(
    [saved.session.reader_name, saved.reader.name],
    ['Global Wren', 'Global Wren']
  );
});

test('a blank or whitespace global name falls through to the username', async (t) => {
  const { bot, readSaved } = await makeBot(t, { sessions: [] });

  const blankGlobal = fakeButton('start_story_the-herbalists-choice');
  blankGlobal.member = { displayName: '   ' };
  blankGlobal.user = { id: USER_ID, globalName: '', username: 'reader' };

  const spaceGlobal = fakeButton('start_story_the-herbalists-choice');
  spaceGlobal.member = { displayName: '   ' };
  spaceGlobal.user = { id: USER_ID, globalName: '   ', username: 'reader' };

  await bot.handleButtonInteraction(blankGlobal);
  await bot.handleButtonInteraction(spaceGlobal);

  const names = [];
  for (const n of [1, 2]) {
    const saved = await readSaved(n);
    names.push([saved.session.reader_name, saved.reader.name]);
  }
  assert.deepStrictEqual(names, [
    ['reader', 'reader'],
    ['reader', 'reader'],
  ]);
});

test('a new game keeps Wren when every name is blank or whitespace', async (t) => {
  const { bot, readSaved } = await makeBot(t, { sessions: [] });

  const blanks = fakeButton('start_story_the-herbalists-choice');
  blanks.member = { displayName: '' };
  blanks.user = { id: USER_ID, globalName: '', username: '' };

  const spaces = fakeButton('start_story_the-herbalists-choice');
  spaces.member = { displayName: '   ' };
  spaces.user = { id: USER_ID, globalName: '  ', username: ' \t ' };

  await bot.handleButtonInteraction(blanks);
  await bot.handleButtonInteraction(spaces);

  const names = [];
  for (const n of [1, 2]) {
    const saved = await readSaved(n);
    names.push([saved.session.reader_name, saved.reader.name]);
  }
  assert.deepStrictEqual(names, [
    ['Wren', 'Wren'],
    ['Wren', 'Wren'],
  ]);
});

test('an opening that meets the end conditions records the ending', async (t) => {
  const { bot, readSaved, recordedEndings } = await makeBot(t, { sessions: [], endConditionsMet: true });

  await bot.handleButtonInteraction(fakeButton('start_story_the-herbalists-choice'));

  assert.strictEqual((await readSaved(1)).session.status, 'concluding');
  assert.deepStrictEqual(recordedEndings, ['session-42-1']);
});

// Shown when the click was already deferred and the game never got going.
// Not the opening fallback, and it names no session.
const NEW_GAME_FAILURE = '❌ The game couldn\'t be started. Please try again.';

function recordPosts(button) {
  const posts = [];
  button.channel.send = async (content) => { posts.push(content); };
  return posts;
}

test('a new game that fails to create after defer sends a follow-up error and writes nothing', async (t) => {
  const { bot, dir, prompted } = await makeBot(t, { sessions: [] });
  const button = fakeButton('start_story_the-herbalists-choice');
  const posts = recordPosts(button);
  const order = [];
  button.deferUpdate = async () => { order.push('defer'); };
  bot.sessionManager.createSession = async () => {
    order.push('create');
    assert.strictEqual(bot.pendingNewGames.get(USER_ID), 1);
    throw new Error('create failed');
  };

  await bot.handleButtonInteraction(button);

  assert.deepStrictEqual(order, ['defer', 'create']);
  assert.deepStrictEqual(button.followUps.map(entry => entry.content), [NEW_GAME_FAILURE]);
  assert.strictEqual(bot.pendingNewGames.size, 0);
  assert.deepStrictEqual(prompted, []);
  assert.deepStrictEqual(button.edits, []);
  assert.deepStrictEqual(posts, []);
  assert.ok(button.followUps.every(entry => !/To begin, @mention me/.test(entry.content)));
  assert.ok(button.followUps.every(entry => !/Session \d/.test(entry.content)));
  const names = await fs.readdir(dir);
  assert.deepStrictEqual(names.filter(name => /^session-\d+-\d+\.json$/.test(name)), []);
  assert.deepStrictEqual(names.filter(name => name.startsWith('active-')), []);
});

test('a new game whose edit reply fails still plays the opening and keeps the session', async (t) => {
  const { bot, dir, prompted, readSaved } = await makeBot(t, { sessions: [] });
  const button = fakeButton('start_story_the-herbalists-choice');
  const posts = recordPosts(button);
  button.editReply = async () => { throw new Error('edit failed'); };
  const errors = [];
  t.mock.method(console, 'error', (...args) => {
    errors.push(args.map(part => String(part)).join(' '));
  });

  await bot.handleButtonInteraction(button);

  assert.deepStrictEqual(button.followUps.map(entry => entry.content), ['You: OPENING']);
  assert.ok(button.followUps.every(entry => !/couldn't be started/.test(entry.content)));
  assert.ok(errors.some(line => line.includes('Failed to edit the generating message:') && line.includes('edit failed')));
  assert.strictEqual(bot.pendingNewGames.size, 0);
  assert.deepStrictEqual(prompted.map(entry => entry.action), ['OPENING']);
  assert.deepStrictEqual(posts, [{
    content: '🎮 <@42> has started **The Herbalist\'s Choice** (Session 1)!'
  }]);
  const saved = await readSaved(1);
  assert.strictEqual(saved.session.turn_count, 1);
  assert.deepStrictEqual(saved.choice_history, ['OPENING']);
  assert.strictEqual(await bot.sessionManager.getActiveSessionNumber(USER_ID), 1);
  const names = await fs.readdir(dir);
  assert.ok(names.includes(`session-${USER_ID}-1.json`));
});

test('a message sent while the opening generates after a failed edit is played after it, in the new game', async (t) => {
  const { bot, prompted, readSaved } = await makeBot(t, { sessions: [1], delays: { OPENING: 50 } });
  await bot.sessionManager.setActiveSession(USER_ID, 1);
  const button = fakeButton('start_story_the-herbalists-choice');
  button.editReply = async () => { throw new Error('edit failed'); };

  const opening = bot.handleButtonInteraction(button);
  // Let the session be created and the opening start before the reader speaks.
  await new Promise(resolve => setTimeout(resolve, 10));
  await Promise.all([opening, bot.handleMessage(fakeMessage('I look around'))]);

  assert.deepStrictEqual(prompted.map(p => [p.action, p.sessionId]), [
    ['OPENING', 'session-42-2'],
    ['I look around', 'session-42-2'],
  ]);
  assert.deepStrictEqual((await readSaved(2)).choice_history, ['OPENING', 'I look around']);
  assert.deepStrictEqual((await readSaved(1)).choice_history, []);
  assert.ok(button.followUps.every(entry => !/couldn't be started/.test(entry.content)));
  assert.strictEqual(bot.pendingNewGames.size, 0);
});

test('a failed edit and a failed opening use the mention-me fallback', async (t) => {
  const { bot, readSaved } = await makeBot(t, { sessions: [] });
  const button = fakeButton('start_story_the-herbalists-choice');
  button.editReply = async () => { throw new Error('edit failed'); };
  bot.narrationService.callLLM = async () => { throw new Error('llm down'); };

  await bot.handleButtonInteraction(button);

  assert.strictEqual(button.followUps.length, 1);
  assert.match(button.followUps[0].content, /To begin, @mention me/);
  assert.match(button.followUps[0].content, /Session 1\b/);
  assert.doesNotMatch(button.followUps[0].content, /couldn't be started/);
  assert.strictEqual((await readSaved(1)).session.turn_count, 0);
  assert.strictEqual(bot.pendingNewGames.size, 0);
});

test('a new-game error follow-up that also fails is logged and the handler resolves', async (t) => {
  const { bot } = await makeBot(t, { sessions: [] });
  const button = fakeButton('start_story_the-herbalists-choice');
  bot.sessionManager.createSession = async () => { throw new Error('create failed'); };
  button.followUp = async () => { throw new Error('follow-up failed'); };
  const errors = [];
  t.mock.method(console, 'error', (...args) => {
    errors.push(args.map(part => String(part)).join(' '));
  });

  await assert.doesNotReject(() => bot.handleButtonInteraction(button));

  assert.ok(errors.some(line => line.includes('follow-up failed')));
  assert.strictEqual(bot.pendingNewGames.size, 0);
  assert.deepStrictEqual(button.followUps, []);
});

test('a failed opening still uses the mention-me fallback', async (t) => {
  const { bot, readSaved } = await makeBot(t, { sessions: [] });
  const button = fakeButton('start_story_the-herbalists-choice');
  bot.narrationService.callLLM = async () => { throw new Error('llm down'); };

  await bot.handleButtonInteraction(button);

  assert.strictEqual(button.followUps.length, 1);
  assert.match(button.followUps[0].content, /To begin, @mention me/);
  assert.match(button.followUps[0].content, /Session 1\b/);
  assert.doesNotMatch(button.followUps[0].content, /couldn't be started/);
  assert.strictEqual((await readSaved(1)).session.turn_count, 0);
});

test('a new game sends the opening and the start announcement', async (t) => {
  const { bot, readSaved } = await makeBot(t, { sessions: [] });
  const button = fakeButton('start_story_the-herbalists-choice');
  const posts = [];
  const order = [];
  button.followUp = async (content) => {
    order.push('followUp');
    button.followUps.push(content);
  };
  button.channel.send = async (content) => {
    order.push('announce');
    posts.push(content);
  };

  await bot.handleButtonInteraction(button);

  assert.deepStrictEqual(order, ['followUp', 'announce']);
  assert.deepStrictEqual(button.followUps.map(entry => entry.content), ['You: OPENING']);
  assert.ok(button.followUps.every(entry => !/To begin, @mention me/.test(entry.content)));
  assert.deepStrictEqual(posts, [{
    content: '🎮 <@42> has started **The Herbalist\'s Choice** (Session 1)!'
  }]);
  const saved = await readSaved(1);
  assert.strictEqual(saved.session.turn_count, 1);
  assert.deepStrictEqual(saved.choice_history, ['OPENING']);
});

test('a start announcement that fails keeps the opening and does not send the mention-me fallback', async (t) => {
  const { bot, readSaved } = await makeBot(t, { sessions: [] });
  const button = fakeButton('start_story_the-herbalists-choice');
  let sends = 0;
  button.channel.send = async () => {
    sends += 1;
    throw new Error('announce failed');
  };
  const errors = [];
  t.mock.method(console, 'error', (...args) => {
    errors.push(args.map(part => String(part)).join(' '));
  });

  await assert.doesNotReject(() => bot.handleButtonInteraction(button));

  assert.strictEqual(sends, 1);
  assert.deepStrictEqual(button.followUps.map(entry => entry.content), ['You: OPENING']);
  assert.ok(button.followUps.every(entry => !/To begin, @mention me/.test(entry.content)));
  assert.ok(errors.some(line => line.includes('Failed to send the start announcement:') && line.includes('announce failed')));
  const saved = await readSaved(1);
  assert.strictEqual(saved.session.turn_count, 1);
  assert.deepStrictEqual(saved.choice_history, ['OPENING']);
});

test('a failed opening whose fallback follow-up also fails is logged and does not announce', async (t) => {
  const { bot, readSaved } = await makeBot(t, { sessions: [] });
  const button = fakeButton('start_story_the-herbalists-choice');
  const posts = recordPosts(button);
  bot.narrationService.callLLM = async () => { throw new Error('llm down'); };
  button.followUp = async () => { throw new Error('fallback failed'); };
  const errors = [];
  t.mock.method(console, 'error', (...args) => {
    errors.push(args.map(part => String(part)).join(' '));
  });

  await assert.doesNotReject(() => bot.handleButtonInteraction(button));

  assert.ok(errors.some(line => line.includes('Error generating opening narration:') && line.includes('llm down')));
  assert.ok(errors.some(line => line.includes('Failed to send the opening fallback:') && line.includes('fallback failed')));
  assert.deepStrictEqual(posts, []);
  assert.deepStrictEqual(button.followUps, []);
  const saved = await readSaved(1);
  assert.strictEqual(saved.session.turn_count, 0);
  assert.deepStrictEqual(saved.choice_history, []);
});

test('a failed opening with a working fallback uses the mention-me text and does not announce', async (t) => {
  const { bot, readSaved } = await makeBot(t, { sessions: [] });
  const button = fakeButton('start_story_the-herbalists-choice');
  const posts = recordPosts(button);
  bot.narrationService.callLLM = async () => { throw new Error('llm down'); };

  await bot.handleButtonInteraction(button);

  assert.strictEqual(button.followUps.length, 1);
  assert.match(button.followUps[0].content, /To begin, @mention me/);
  assert.match(button.followUps[0].content, /Session 1\b/);
  assert.doesNotMatch(button.followUps[0].content, /couldn't be started/);
  assert.doesNotMatch(button.followUps[0].content, /has started/);
  assert.deepStrictEqual(posts, []);
  assert.strictEqual((await readSaved(1)).session.turn_count, 0);
  assert.deepStrictEqual((await readSaved(1)).choice_history, []);
});

// --- Junk filter -------------------------------------------------------------

test('obvious junk is rejected locally and Jev is not called', async (t) => {
  const { bot, prompted, warnings } = await makeBot(t, { typesafeApiKey: 'test-key' });
  const calls = mockFetch(t, () => {
    throw new Error('Jev should not be called');
  });

  for (const action of ['aaaa', '12345', '!?!?!?', 'qwerty', 'asdfgh', 'zxcvbnm', 'ytrewq', 'mnbv']) {
    const message = fakeMessage(action);
    await bot.handleMessage(message);
    assert.strictEqual(message.replies.length, 1, action);
    assert.ok(CLARIFICATIONS.includes(message.replies[0]), action);
  }

  assert.strictEqual(calls.length, 0);
  assert.strictEqual(prompted.length, 0);
  assert.deepStrictEqual(warnings, []);
});

test('real words and healthcheck or resume phrases reach the narrator', async (t) => {
  const { bot, prompted } = await makeBot(t, { typesafeApiKey: 'test-key' });
  const calls = mockFetch(t, () => jevResult(0.1));
  const actions = ['flask', 'quiet', 'pour', 'look', 'wait', 'yes', 'continue', 'you there?', 'I look around the room'];

  for (const action of actions) {
    const message = fakeMessage(action);
    await bot.handleMessage(message);
    assert.deepStrictEqual(message.replies, [`You: ${action}`], action);
  }

  assert.deepStrictEqual(prompted.map(entry => entry.action), actions);
  assert.strictEqual(calls.length, actions.length);
  assert.ok(calls.every(call => call.url === 'https://api.typesafe.ai/v1/systemone'));
  assert.strictEqual(calls[0].body.model, 'jev-1.14.0');
  assert.strictEqual(calls[0].body.state.message, 'flask');
  assert.match(calls[0].body.state.note, /player message in an interactive story/i);
  assert.strictEqual(calls[0].opts.headers.Authorization, 'Bearer test-key');
});

test('a message Jev calls junk gets the canned reply and does not reach the narrator', async (t) => {
  const { bot, prompted, dir } = await makeBot(t, { typesafeApiKey: 'test-key' });
  const file = path.join(dir, `session-${USER_ID}-1.json`);
  const before = await fs.readFile(file, 'utf8');
  const calls = mockFetch(t, () => jevResult(0.95));
  const message = fakeMessage('plokij');

  await bot.handleMessage(message);

  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].body.state.message, 'plokij');
  assert.strictEqual(message.replies.length, 1);
  assert.ok(CLARIFICATIONS.includes(message.replies[0]));
  assert.strictEqual(prompted.length, 0);
  assert.strictEqual(await fs.readFile(file, 'utf8'), before);
});

test('a bare @mention, alone or followed by whitespace, gets a clarification and does not call Jev or the narrator', async (t) => {
  const { bot, prompted, dir } = await makeBot(t, { typesafeApiKey: 'test-key' });
  const file = path.join(dir, `session-${USER_ID}-1.json`);
  const before = await fs.readFile(file, 'utf8');
  const namesBefore = await fs.readdir(dir);
  const calls = mockFetch(t, () => {
    throw new Error('Jev should not be called');
  });
  let locked = false;
  bot.sessionManager.withUserLock = () => {
    locked = true;
    throw new Error('a bare mention must not take the user lock');
  };

  for (const content of [`<@${BOT_ID}>`, `<@${BOT_ID}> `, `<@${BOT_ID}> \n\t`]) {
    const message = fakeMessage('');
    message.content = content;
    let reacted = false;
    message.react = async () => { reacted = true; };

    await bot.handleMessage(message);

    assert.strictEqual(message.replies.length, 1, JSON.stringify(content));
    assert.ok(CLARIFICATIONS.includes(message.replies[0]), JSON.stringify(content));
    assert.strictEqual(reacted, false, JSON.stringify(content));
  }

  assert.strictEqual(calls.length, 0);
  assert.strictEqual(prompted.length, 0);
  assert.strictEqual(locked, false);
  assert.strictEqual(await fs.readFile(file, 'utf8'), before);
  assert.deepStrictEqual((await fs.readdir(dir)).sort(), namesBefore.sort());
});

test('a mention followed by an action still reaches the narrator', async (t) => {
  const { bot, prompted } = await makeBot(t, { typesafeApiKey: 'test-key' });
  mockFetch(t, () => jevResult(0.1));
  const message = fakeMessage('I look around');

  await bot.handleMessage(message);

  assert.strictEqual(message.content, `<@${BOT_ID}> I look around`);
  assert.deepStrictEqual(message.replies, ['You: I look around']);
  assert.deepStrictEqual(prompted.map(entry => entry.action), ['I look around']);
});

test('a Noul of 0.5 fails open and the message reaches the narrator', async (t) => {
  const { bot, prompted } = await makeBot(t, { typesafeApiKey: 'test-key' });
  mockFetch(t, () => jevResult(0.5));
  const message = fakeMessage('flask');

  await bot.handleMessage(message);

  assert.deepStrictEqual(message.replies, ['You: flask']);
  assert.deepStrictEqual(prompted.map(entry => entry.action), ['flask']);
});

test('a Noul of 0.7 is not junk', async (t) => {
  const { bot, prompted } = await makeBot(t, { typesafeApiKey: 'test-key' });
  mockFetch(t, () => jevResult(0.7));
  const message = fakeMessage('flask');

  await bot.handleMessage(message);

  assert.deepStrictEqual(message.replies, ['You: flask']);
  assert.strictEqual(prompted.length, 1);
});

test('a Jev timeout lets the message through', async (t) => {
  const { bot, prompted, warnings } = await makeBot(t, { typesafeApiKey: 'test-key' });
  mockFetch(t, () => {
    const error = new Error('The operation was aborted due to timeout');
    error.name = 'TimeoutError';
    throw error;
  });
  const message = fakeMessage('flask');

  await bot.handleMessage(message);

  assert.deepStrictEqual(message.replies, ['You: flask']);
  assert.strictEqual(prompted.length, 1);
  assert.ok(warnings.some(line => /TimeoutError/.test(line)));
  assert.ok(warnings.every(line => !line.includes('test-key')));
});

test('a Jev HTTP 500 lets the message through', async (t) => {
  const { bot, prompted, warnings } = await makeBot(t, { typesafeApiKey: 'test-key' });
  mockFetch(t, () => ({ ok: false, status: 500, text: async () => 'nope', json: async () => ({}) }));
  const message = fakeMessage('flask');

  await bot.handleMessage(message);

  assert.deepStrictEqual(message.replies, ['You: flask']);
  assert.strictEqual(prompted.length, 1);
  assert.ok(warnings.some(line => /HTTP 500/.test(line)));
  assert.ok(warnings.every(line => !line.includes('test-key')));
});

test('a missing TypeSafe key lets the message through without calling Jev', async (t) => {
  const { bot, prompted, warnings } = await makeBot(t, { typesafeApiKey: null });
  const calls = mockFetch(t, () => {
    throw new Error('Jev should not be called');
  });
  const message = fakeMessage('flask');

  await bot.handleMessage(message);

  assert.deepStrictEqual(message.replies, ['You: flask']);
  assert.strictEqual(prompted.length, 1);
  assert.strictEqual(calls.length, 0);
  assert.ok(warnings.some(line => /missing/i.test(line)));
});

// --- MessageCreate listener --------------------------------------------------

function messageCreateListener(bot) {
  const listeners = bot.client.listeners(Events.MessageCreate);
  assert.strictEqual(listeners.length, 1);
  return listeners[0];
}

function stubRejectingReply(message) {
  let replyCalls = 0;
  message.reply = async () => {
    replyCalls += 1;
    throw new Error('reply failed');
  };
  return () => replyCalls;
}

test('a bare @mention whose reply rejects is logged and the MessageCreate listener resolves', async (t) => {
  const { bot, dir, prompted } = await makeBot(t, { typesafeApiKey: 'test-key' });
  const file = path.join(dir, `session-${USER_ID}-1.json`);
  const before = await fs.readFile(file, 'utf8');
  const namesBefore = await fs.readdir(dir);
  const calls = mockFetch(t, () => {
    throw new Error('Jev should not be called');
  });
  const errors = [];
  t.mock.method(console, 'error', (...args) => {
    errors.push(args.map(part => String(part)).join(' '));
  });
  const message = fakeMessage('');
  message.content = `<@${BOT_ID}>`;
  const replyCalls = stubRejectingReply(message);

  await assert.doesNotReject(() => messageCreateListener(bot)(message));

  assert.strictEqual(replyCalls(), 1);
  assert.ok(errors.some(line => line.includes('Error handling message create:') && line.includes('reply failed')));
  assert.strictEqual(calls.length, 0);
  assert.strictEqual(prompted.length, 0);
  assert.strictEqual(await fs.readFile(file, 'utf8'), before);
  assert.deepStrictEqual((await fs.readdir(dir)).sort(), namesBefore.sort());
});

test('a junk message whose reply rejects is logged and the MessageCreate listener resolves', async (t) => {
  const { bot, dir, prompted } = await makeBot(t, { typesafeApiKey: 'test-key' });
  const file = path.join(dir, `session-${USER_ID}-1.json`);
  const before = await fs.readFile(file, 'utf8');
  const namesBefore = await fs.readdir(dir);
  const calls = mockFetch(t, () => {
    throw new Error('Jev should not be called');
  });
  const errors = [];
  t.mock.method(console, 'error', (...args) => {
    errors.push(args.map(part => String(part)).join(' '));
  });
  const message = fakeMessage('aaaa');
  const replyCalls = stubRejectingReply(message);

  await assert.doesNotReject(() => messageCreateListener(bot)(message));

  assert.strictEqual(replyCalls(), 1);
  assert.ok(errors.some(line => line.includes('Error handling message create:') && line.includes('reply failed')));
  assert.strictEqual(calls.length, 0);
  assert.strictEqual(prompted.length, 0);
  assert.strictEqual(await fs.readFile(file, 'utf8'), before);
  assert.deepStrictEqual((await fs.readdir(dir)).sort(), namesBefore.sort());
});

test('a normal mention with an action still reaches the narrator from MessageCreate', async (t) => {
  const { bot, prompted } = await makeBot(t, { typesafeApiKey: 'test-key' });
  mockFetch(t, () => jevResult(0.1));
  const message = fakeMessage('I look around');

  await messageCreateListener(bot)(message);

  assert.strictEqual(message.content, `<@${BOT_ID}> I look around`);
  assert.deepStrictEqual(message.replies, ['You: I look around']);
  assert.deepStrictEqual(prompted.map(entry => entry.action), ['I look around']);
});

// --- Client error listener ---------------------------------------------------

test('emitting error on the client is logged and does not throw', async (t) => {
  const { bot } = await makeBot(t, { sessions: [] });
  const errors = [];
  t.mock.method(console, 'error', (...args) => {
    errors.push(args.map(part => String(part)).join(' '));
  });
  const failure = new Error('gateway blew up');

  // No listener is added here. Emitting 'error' throws when the client has
  // none, so a missing handler fails this test instead of being hidden.
  assert.doesNotThrow(() => {
    bot.client.emit('error', failure);
  });

  assert.ok(errors.some(line => line.includes('Discord client error:') && line.includes('gateway blew up')));
});
