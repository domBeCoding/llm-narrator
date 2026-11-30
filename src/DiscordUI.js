const { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } = require('discord.js');

class DiscordUI {
  constructor(storyManager, sessionManager) {
    this.storyManager = storyManager;
    this.sessionManager = sessionManager;
  }

  // Discord rejects an empty message, a chunk of only newlines, and anything
  // over maxLength (2000). Pack on newline boundaries first. A line that is
  // still too long breaks at the last space in the window, or at maxLength
  // when it has no space. A mid-line break does not insert a character.
  // Empty input stays ['']. Newline-only input does too: a send loop that
  // receives [] sends nothing and looks like success, while [''] still
  // attempts a reply and hits the caller's catch path. A newline that would
  // be its own chunk is attached to the next chunk when it still fits, and
  // skipped when it does not.
  splitMessage(text, maxLength = 2000) {
    if (text.length <= maxLength) {
      return /^\n+$/.test(text) ? [''] : [text];
    }

    const chunks = [];
    let start = 0;

    while (start < text.length) {
      if (text.length - start <= maxLength) {
        chunks.push(text.slice(start));
        break;
      }

      const windowEnd = start + maxLength;

      // The next character is a newline, so the window is complete lines.
      // That boundary newline is the split. It is not emitted on its own,
      // including when it is the last character of the text.
      if (text[windowEnd] === '\n') {
        chunks.push(text.slice(start, windowEnd));
        start = windowEnd + 1;
        continue;
      }

      const window = text.slice(start, windowEnd);
      const newlineAt = window.lastIndexOf('\n');
      if (newlineAt > 0) {
        chunks.push(text.slice(start, start + newlineAt));
        start += newlineAt + 1;
        continue;
      }

      // A newline at the start of the window cannot be a left-hand piece
      // without an empty chunk. Hold it so the pack step can attach it.
      if (newlineAt === 0) {
        chunks.push('\n');
        start += 1;
        continue;
      }

      const spaceAt = window.lastIndexOf(' ');
      const cut = spaceAt >= 0 ? spaceAt + 1 : maxLength;
      chunks.push(text.slice(start, start + cut));
      start += cut;
    }

    // Never hand Discord a chunk made only of newlines. Attach as many of
    // those newlines as still fit on the next chunk; skip the rest. A run
    // left over after the last chunk, including a lone trailing newline, is
    // dropped. If nothing remains, return [''] so the caller does not treat
    // an empty list as a successful send.
    const packed = [];
    let heldNewlines = '';
    for (const chunk of chunks) {
      if (/^\n+$/.test(chunk)) {
        heldNewlines += chunk;
        continue;
      }
      if (heldNewlines) {
        const room = maxLength - chunk.length;
        if (room > 0) {
          const take = Math.min(room, heldNewlines.length);
          packed.push(heldNewlines.slice(heldNewlines.length - take) + chunk);
        } else {
          packed.push(chunk);
        }
        heldNewlines = '';
      } else {
        packed.push(chunk);
      }
    }
    return packed.length > 0 ? packed : [''];
  }

  buildStorySelectionUI() {
    const embed = new EmbedBuilder()
      .setTitle('🎮 Welcome to NarratorBot')
      .setDescription('Choose a story to begin your adventure:')
      .setColor(0x5865F2);

    const rows = [];
    let currentRow = new ActionRowBuilder();
    let buttonCount = 0;

    for (const [storyId, story] of this.storyManager.getAllStories()) {
      embed.addFields({
        name: story.title,
        value: `${story.description}\n*${story.genre} • ${story.estimatedPlayTime}*`,
        inline: false
      });

      const button = new ButtonBuilder()
        .setCustomId(`start_story_${storyId}`)
        .setLabel(`Start: ${story.title}`)
        .setStyle(ButtonStyle.Primary);

      currentRow.addComponents(button);
      buttonCount++;

      if (buttonCount % 5 === 0) {
        rows.push(currentRow);
        currentRow = new ActionRowBuilder();
      }
    }

    if (currentRow.components.length > 0) {
      rows.push(currentRow);
    }

    return { embed, rows };
  }

  async buildSessionSelectionUI(userId) {
    const sessions = await this.sessionManager.getUserSessions(userId);

    if (sessions.length === 0) {
      return null;
    }

    const embed = new EmbedBuilder()
      .setTitle('📚 Your Previous Sessions')
      .setDescription('Select a session to continue, or start a new game:')
      .setColor(0x5865F2);

    const rows = [];
    let currentRow = new ActionRowBuilder();
    let buttonCount = 0;

    for (const session of sessions.slice(0, 10)) {
      const story = this.storyManager.getStory(session.storyId);
      const date = new Date(session.startedAt).toLocaleDateString();
      const status = session.status === 'completed' ? '✅' : '🎮';

      embed.addFields({
        name: `${status} Session ${session.sessionNumber} — ${story?.title || 'Unknown'}`,
        value: `Started: ${date} • Turns: ${session.turnCount} • Status: ${session.status}`,
        inline: false
      });

      const button = new ButtonBuilder()
        .setCustomId(`load_session_${session.sessionNumber}`)
        .setLabel(`Load Session ${session.sessionNumber}`)
        .setStyle(ButtonStyle.Secondary);

      currentRow.addComponents(button);
      buttonCount++;

      if (buttonCount % 5 === 0) {
        rows.push(currentRow);
        currentRow = new ActionRowBuilder();
      }
    }

    if (currentRow.components.length > 0) {
      rows.push(currentRow);
    }

    const newGameRow = new ActionRowBuilder();
    newGameRow.addComponents(
      new ButtonBuilder()
        .setCustomId('start_new_game')
        .setLabel('🎮 Start New Game')
        .setStyle(ButtonStyle.Primary)
    );
    rows.push(newGameRow);

    return { embed, rows };
  }
}

module.exports = DiscordUI;
