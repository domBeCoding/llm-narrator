const { Client, GatewayIntentBits, Events, REST, Routes, SlashCommandBuilder, EmbedBuilder } = require('discord.js');
const { isGibberish } = require('./utils');
const { JevClient } = require('./JevClient');
const { loadTypesafeApiKey } = require('./typesafeKey');
const { tidyReaderName } = require('./SessionManager');

// A short label for /status. "halden_reconciled" becomes "Halden reconciled".
function readableEnding(endingVariant) {
  if (!Array.isArray(endingVariant) || endingVariant.length === 0) return null;
  return endingVariant.map(id => {
    const text = String(id).replace(/_/g, ' ').trim();
    if (!text) return String(id);
    return text.charAt(0).toUpperCase() + text.slice(1);
  }).join(', ');
}

// In-character reply when a turn fails, including a narration call that still fails after its one retry.
const NARRATION_FAILURE_REPLY = 'The Narrator\'s lantern gutters for a moment. \'Forgive me, the page blurred. Could you tell me that again?\'';

// Kept as they are. Junk, whether caught locally or by Jev, uses one of these.
const CLARIFICATIONS = [
  'The Narrator pauses, quill hovering over the page. \'Sorry, I didn\'t quite catch that. What did you want to do?\'',
  'The story holds its breath. \'Give me that again — what\'s your move?\'',
  'The Narrator tilts their head. \'I want to make sure I got that right. What are you doing?\'',
  'The Narrator looks up from their notes. \'I didn\'t understand that. What action do you want to take?\''
];

class Bot {
  constructor({ secretsManager, storyManager, sessionManager, narrationService, discordUI, llmCredentialsSecret, typesafeApiKey = null, jevTimeoutMs } = {}) {
    this.secretsManager = secretsManager;
    this.llmCredentialsSecret = llmCredentialsSecret;
    this.typesafeApiKey = typesafeApiKey;
    this.jevTimeoutMs = jevTimeoutMs;
    this.storyManager = storyManager;
    this.sessionManager = sessionManager;
    this.narrationService = narrationService;
    this.discordUI = discordUI;

    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
      ]
    });

    this.discordToken = null;
    // userId -> number of new games clicked but not yet created.
    this.pendingNewGames = new Map();
    this._setupEventHandlers();
  }

  _setupEventHandlers() {
    // captureRejections is on, so a rejected listener is emitted here. Log it
    // and do not rethrow: with no listener this event crashes the process.
    // No process-level handler. Node already logs and exits on those.
    this.client.on(Events.Error, (error) => {
      console.error('Discord client error:', error);
    });

    this.client.once(Events.ClientReady, async (readyClient) => {
      console.log(`NarratorBot is online as ${readyClient.user.tag}`);
      await this.registerSlashCommands();
    });

    this.client.on(Events.MessageCreate, async (message) => {
      try {
        await this.handleMessage(message);
      } catch (error) {
        console.error('Error handling message create:', error);
        console.error('Error stack:', error.stack);
      }
    });

    this.client.on(Events.InteractionCreate, async (interaction) => {
      try {
        console.log('[DEBUG] Interaction received:', interaction.type, interaction.customId || interaction.commandName);
        if (interaction.isChatInputCommand()) {
          await this.handleSlashCommand(interaction);
        } else if (interaction.isButton()) {
          await this.handleButtonInteraction(interaction);
        }
      } catch (error) {
        console.error('Error handling interaction:', error);
        console.error('Error stack:', error.stack);
        try {
          if (interaction.replied || interaction.deferred) {
            await interaction.followUp({ content: 'An error occurred!', ephemeral: true });
          } else {
            await interaction.reply({ content: 'An error occurred!', ephemeral: true });
          }
        } catch (replyError) {
          console.error('Failed to send error message:', replyError);
        }
      }
    });
  }

  async init() {
    try {
      // Environment first, SSM when that value is unset. The client is created
      // only inside the lookup, so AWS is not contacted when the environment
      // already holds the secrets. Values are never logged.
      const discordFromEnv = process.env.DISCORD_TOKEN;
      const llmFromEnv = process.env.LLM_API_KEY;

      if (discordFromEnv && llmFromEnv) {
        console.log('Using Discord token and LLM API key from the environment');
      } else if (discordFromEnv || llmFromEnv) {
        console.log('Loading secrets from the environment and SSM...');
      } else {
        console.log('Loading secrets from SSM...');
      }

      if (discordFromEnv) {
        this.discordToken = discordFromEnv;
      } else {
        this.discordToken = await this.secretsManager.getSecret('narrator-bot');
      }

      if (llmFromEnv) {
        this.narrationService.apiKey = llmFromEnv;
      } else {
        this.narrationService.apiKey = await this.secretsManager.getSecret(this.llmCredentialsSecret);
      }

      // Optional. A missing TypeSafe key must not stop startup.
      // loadTypesafeApiKey uses TYPESAFE_API_KEY and does not call SSM when it is set.
      this.typesafeApiKey = await loadTypesafeApiKey(this.secretsManager);

      console.log('Loading story data...');
      await this.storyManager.loadStoryData();

      console.log('Logging in to Discord...');
      await this.client.login(this.discordToken);

    } catch (error) {
      console.error('Failed to initialize bot:', error);
      process.exit(1);
    }
  }

  async registerSlashCommands() {
    const commands = [
      new SlashCommandBuilder()
        .setName('start')
        .setDescription('Start a new story adventure'),
      new SlashCommandBuilder()
        .setName('restart')
        .setDescription('Restart with a new story or continue a previous session'),
      new SlashCommandBuilder()
        .setName('status')
        .setDescription('Check your current game status')
    ].map(command => command.toJSON());

    const rest = new REST({ version: '10' }).setToken(this.discordToken);

    try {
      console.log('Registering slash commands...');

      const guilds = this.client.guilds.cache;

      for (const [guildId, guild] of guilds) {
        await rest.put(
          Routes.applicationGuildCommands(this.client.user.id, guildId),
          { body: commands }
        );
        console.log(`Registered commands to guild: ${guild.name} (${guildId})`);
      }

      console.log('Slash commands registered successfully');
    } catch (error) {
      console.error('Failed to register slash commands:', error);
    }
  }

  async handleSlashCommand(interaction) {
    const { commandName, user } = interaction;

    if (commandName === 'start') {
      const activeSession = await this.sessionManager.getActiveSession(user.id);

      if (activeSession && (activeSession.session.status === 'active' || activeSession.session.status === 'concluding')) {
        const story = this.storyManager.getStory(activeSession.session.story_id);
        const statusHint = activeSession.session.status === 'concluding' ? ' Your story is in its final turn — @mention me with your last action to see the ending.' : '';
        await interaction.reply({
          content: `You already have an active game of **${story?.title || 'Unknown Story'}**. Use \`/restart\` to start a new game, or continue playing by @mentioning me with your action.${statusHint}`,
          ephemeral: true
        });
        return;
      }

      const { embed, rows } = this.discordUI.buildStorySelectionUI();
      await interaction.reply({
        embeds: [embed],
        components: rows,
        ephemeral: true
      });

    } else if (commandName === 'restart') {
      const sessions = await this.sessionManager.getUserSessions(user.id);

      if (sessions.length === 0) {
        const { embed, rows } = this.discordUI.buildStorySelectionUI();
        await interaction.reply({
          content: '🎮 Starting your first game...',
          embeds: [embed],
          components: rows,
          ephemeral: true
        });
        return;
      }

      const sessionUI = await this.discordUI.buildSessionSelectionUI(user.id);
      await interaction.reply({
        content: '🔄 Choose a session to continue, or start a new game:',
        embeds: [sessionUI.embed],
        components: sessionUI.rows,
        ephemeral: true
      });

    } else if (commandName === 'status') {
      const session = await this.sessionManager.getActiveSession(user.id);

      if (!session) {
        await interaction.reply({
          content: 'You don\'t have an active game. Use `/start` to begin!',
          ephemeral: true
        });
        return;
      }

      const story = this.storyManager.getStory(session.session.story_id);
      const fields = [
        { name: 'Status', value: session.session.status, inline: true },
        { name: 'Turn', value: String(session.session.turn_count), inline: true },
        { name: 'Started', value: new Date(session.session.started_at).toLocaleDateString(), inline: true },
        { name: 'Current Scene', value: session.story.current_scene || 'Unknown', inline: false },
      ];
      const ending = readableEnding(session.session.ending_variant);
      if (ending) fields.push({ name: 'Ending', value: ending, inline: false });
      const embed = new EmbedBuilder()
        .setTitle(`📖 ${story?.title || 'Current Game'}`)
        .setColor(0x5865F2)
        .addFields(fields);

      await interaction.reply({
        embeds: [embed],
        ephemeral: true
      });
    }
  }

  markNewGamePending(userId, change) {
    const count = (this.pendingNewGames.get(userId) || 0) + change;
    if (count > 0) this.pendingNewGames.set(userId, count);
    else this.pendingNewGames.delete(userId);
  }

  async handleButtonInteraction(interaction) {
    const { customId, user } = interaction;

    if (customId.startsWith('start_story_')) {
      const storyId = customId.replace('start_story_', '');
      const story = this.storyManager.getStory(storyId);

      if (!story) {
        await interaction.reply({
          content: '❌ Story not found. Please try again.',
          ephemeral: true
        });
        return;
      }

      // Creating the game and playing its opening is one of this reader's
      // turns, so two clicks cannot both take the same session number and no
      // message can be played in the new game before its opening. Messages
      // that arrive while it is pending wait for it and go to the new game.
      // The click is acknowledged first, because the queue may be busy for
      // longer than Discord waits for a reply.
      this.markNewGamePending(user.id, 1);
      const acknowledged = interaction.deferUpdate();
      acknowledged.catch(() => {});

      await this.sessionManager.withUserLock(user.id, async () => {
        let session, sessionNumber;
        try {
          try {
            // Server nickname first, then the Discord display name, then the
            // handle. Skip a value that tidies to nothing, so a blank nickname
            // does not hide a usable name. Direct messages have no member.
            const readerName = [
              interaction.member && interaction.member.displayName,
              user.globalName,
              user.username,
            ].map(candidate => tidyReaderName(candidate)).find(name => name) || '';
            ({ session, sessionNumber } = await this.sessionManager.createSession(user.id, readerName, storyId));
          } finally {
            this.markNewGamePending(user.id, -1);
          }
        } catch (error) {
          // The click is already deferred, so the failure has to be answered
          // from here. Waiting for the defer first keeps the follow-up from
          // racing it. A failed defer is ignored so the reader still hears back.
          console.error('Error starting a new game:', error);
          try {
            await acknowledged;
          } catch {
            // Ignore a defer failure.
          }
          try {
            await interaction.followUp({
              content: '❌ The game couldn\'t be started. Please try again.'
            });
          } catch (followUpError) {
            console.error('Failed to send new-game error:', followUpError);
          }
          return;
        }

        // The session exists. A failed "generating" edit, or a defer that
        // rejects only after the session was created, is logged and skipped.
        // The opening still plays, and that follow-up is the reply.
        try {
          await acknowledged;
          await interaction.editReply({
            content: `🎮 **${story.title}** — Session ${sessionNumber}\n\n*Generating your opening scene...*`,
            embeds: [],
            components: []
          });
        } catch (error) {
          console.error('Failed to edit the generating message:', error);
        }

        try {
          const openingAction = story.openingAction
            || 'This is the opening turn. Set the scene where the story begins, introduce the reader to their surroundings, and establish the situation that sets the story in motion.';
          const prompt = this.narrationService.buildPrompt(session, openingAction);
          const response = await this.narrationService.callLLM(prompt, session);
          const { narration, stateUpdate } = this.narrationService.parseResponse(response);

          this.narrationService.applyStateUpdates(session, stateUpdate, narration, openingAction);

          if (this.narrationService.evaluateEndConditions(session, story.config)) {
            this.beginConclusion(session, story.config);
          }

          await this.sessionManager.saveSession(user.id, sessionNumber, session);

          const chunks = this.discordUI.splitMessage(narration);
          for (const chunk of chunks) {
            await interaction.followUp({ content: chunk });
          }
        } catch (error) {
          console.error('Error generating opening narration:', error);
          try {
            await interaction.followUp({
              content: `🎮 **${story.title}** — Session ${sessionNumber}\n\n${story.description}\n\n*${story.genre} • ${story.estimatedPlayTime}*\n\n---\n\nTo begin, @mention me with your first action. For example:\n\`@NarratorBot I look around the room\``
            });
          } catch (followUpError) {
            console.error('Failed to send the opening fallback:', followUpError);
          }
          return;
        }

        // The opening is already delivered. A failed announcement is logged
        // here and must not fall through to the mention-me fallback.
        try {
          await interaction.channel.send({
            content: `🎮 <@${user.id}> has started **${story.title}** (Session ${sessionNumber})!`
          });
        } catch (error) {
          console.error('Failed to send the start announcement:', error);
        }
      });

    } else if (customId.startsWith('load_session_')) {
      const sessionNumber = parseInt(customId.replace('load_session_', ''));
      const session = await this.sessionManager.getSessionByNumber(user.id, sessionNumber);

      if (!session) {
        await interaction.reply({
          content: '❌ Session not found. Please try again.',
          ephemeral: true
        });
        return;
      }

      await this.sessionManager.setActiveSession(user.id, sessionNumber);

      const story = this.storyManager.getStory(session.session.story_id);
      let closing = 'To continue, @mention me with your next action.';
      if (session.session.status === 'completed') {
        closing = 'This story has already been completed. Use `/restart` to play again!';
      } else if (session.session.status === 'concluding') {
        closing = 'Your story is in its final turn. @mention me with your last action to see the ending.';
      }

      await interaction.update({
        content: `📚 **${story?.title || 'Unknown Story'}** — Session ${sessionNumber}\n\nStatus: ${session.session.status}\nTurns: ${session.session.turn_count}\nStarted: ${new Date(session.session.started_at).toLocaleDateString()}\n\n---\n\n${closing}`,
        embeds: [],
        components: []
      });

    } else if (customId === 'start_new_game') {
      console.log('[DEBUG] start_new_game button pressed by', user.username);
      try {
        const { embed, rows } = this.discordUI.buildStorySelectionUI();
        await interaction.update({
          content: '🎮 Choose a story to begin:',
          embeds: [embed],
          components: rows
        });
        console.log('[DEBUG] start_new_game UI sent successfully');
      } catch (error) {
        console.error('[ERROR] start_new_game failed:', error);
        throw error;
      }
    }
  }

  async handleMessage(message) {
    if (message.author.bot) return;
    if (!message.guild) return;
    if (!message.mentions.has(this.client.user.id)) return;

    const userAction = message.content.replace(/<@!?\d+>/g, '').trim();
    const userId = message.author.id;
    const username = message.author.username;

    if (!userAction) {
      const reply = CLARIFICATIONS[Math.floor(Math.random() * CLARIFICATIONS.length)];
      await message.reply(reply);
      return;
    }

    // Obvious mash is rejected here. Anything else is asked of Jev before the
    // message joins the session queue or reaches the narrator.
    if (await this._messageIsJunk(userAction)) {
      const reply = CLARIFICATIONS[Math.floor(Math.random() * CLARIFICATIONS.length)];
      await message.reply(reply);
      return;
    }

    // Work out which session this message is for now, as it arrives, so a
    // switch the reader makes while it waits in the queue cannot move it.
    // If a new game is being set up, the message is for that game instead.
    const target = this.pendingNewGames.has(userId)
      ? null
      : this.sessionManager.getActiveSessionNumber(userId);
    if (target) target.catch(() => {});

    // One turn at a time per reader: each turn loads, calls the AI and saves
    // before the next starts, so a quick second message cannot overwrite the
    // first one's save. Joining the queue straight away keeps messages in the
    // order they arrived.
    const turn = this.sessionManager.withUserLock(userId, async () => {
      try {
        await message.channel.sendTyping();
        console.log(`[DEBUG] Processing action from ${username}: ${userAction}`);

        const sessionNumber = target ? await target : await this.sessionManager.getActiveSessionNumber(userId);
        const session = sessionNumber === null
          ? null
          : await this.sessionManager.getSessionByNumber(userId, sessionNumber);

        if (!session) {
          await message.reply('You don\'t have an active game. Use `/start` to begin a new story!');
          return;
        }

        if (session.session.status === 'completed') {
          await message.reply('This story has already been completed. Use `/restart` to play again!');
          return;
        }

        const story = this.storyManager.getStory(session.session.story_id);

        console.log('[DEBUG] Building prompt...');
        const prompt = this.narrationService.buildPrompt(session, userAction);
        console.log('[DEBUG] Calling LLM API...');
        const response = await this.narrationService.callLLM(prompt, session);
        console.log('[DEBUG] LLM response received');

        const { narration, stateUpdate } = this.narrationService.parseResponse(response);
        console.log('[DEBUG] Narration length:', narration.length);

        this.narrationService.applyStateUpdates(session, stateUpdate, narration, userAction);

        // Only a story turn (a reply with a state block) can be the ending. A
        // healthcheck, clarification or resume reply on the final turn has no
        // block, so the story stays concluding until the reader acts.
        if (session.session.status === 'concluding') {
          if (stateUpdate) {
            session.session.status = 'completed';
            console.log('[DEBUG] Story concluded, setting status to completed');
          }
        } else if (this.narrationService.evaluateEndConditions(session, story.config)) {
          this.beginConclusion(session, story.config);
          console.log('[DEBUG] End conditions met, setting status to concluding');
        }

        await this.sessionManager.saveSession(userId, sessionNumber, session);

        const chunks = this.discordUI.splitMessage(narration);
        for (const chunk of chunks) {
          await message.reply(chunk);
        }

      } catch (error) {
        console.error('Error handling message:', error);
        await message.reply(NARRATION_FAILURE_REPLY);
      }
    });

    try {
      await message.react('👀');
    } catch (reactError) {
      console.error('Failed to add reaction:', reactError);
    }

    await turn;
  }

  // First move from active to concluding. The ending is chosen here, from
  // the flags just saved, and kept when the concluding story turn completes.
  beginConclusion(session, config) {
    session.session.status = 'concluding';
    this.narrationService.recordEnding(session, config);
  }

  async _messageIsJunk(userAction) {
    if (isGibberish(userAction)) return true;

    const options = { apiKey: this.typesafeApiKey };
    if (this.jevTimeoutMs != null) options.timeoutMs = this.jevTimeoutMs;
    const client = new JevClient(options);
    return client.isJunk(userAction);
  }
}

module.exports = Bot;
