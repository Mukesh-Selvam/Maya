# ORBIT

## Master Product Requirements, Feature Specification & Development Roadmap

**Product tagline:** One Core. Infinite Intelligence.

**Product category:** Personal AI Companion & AI Operating Environment  
**Initial platform:** Windows 11 Desktop  
**Development approach:** Phase-by-phase, modular, extensible architecture  
**Product vision:** Build one intelligent companion that connects AI models, agents, applications, information, tools and workflows in a unified environment, always under the user's control.

---

# 1. PRODUCT VISION

ORBIT is a personal AI companion and intelligent desktop environment.

It should combine the conversational experience of modern AI assistants, the capabilities of AI coding agents, the intelligence of local and cloud language models, and controlled access to the user's digital workspace.

ORBIT must support:

- Everyday conversations.
- Learning and education.
- Software development.
- Research and analysis.
- Personal productivity.
- Document intelligence.
- Voice interaction.
- Project management.
- Windows computer assistance.
- API management.
- AI agent collaboration.
- Workflow automation.
- Personal knowledge management.
- Offline AI capabilities.

ORBIT should provide one unified interface rather than requiring users to operate multiple disconnected AI tools.

## Core philosophy

1. One AI companion.
2. Multiple intelligence providers.
3. Unlimited specialized agents.
4. Online and offline intelligence.
5. Persistent, user-controlled knowledge.
6. Natural text and voice interaction.
7. Controlled computer automation.
8. Extensible integrations.
9. Security and privacy by design.

# 2. TARGET USERS

ORBIT should be useful to multiple categories of users.

## 2.1 Students

- Personalized AI tutor.
- Exam preparation.
- Notes and document summarization.
- Programming assistance.
- Quiz generation.
- Learning roadmaps.
- Assignment organization.
- Research assistance.
- Progress tracking.

## 2.2 Software developers

- Repository understanding.
- Code generation.
- Debugging.
- AI coding agents.
- Git management.
- Terminal assistance.
- API testing.
- Documentation generation.
- Testing and code review.
- Development automation.

## 2.3 Professionals

- Email assistance.
- Calendar management.
- Meeting summaries.
- Document creation.
- Research.
- Task management.
- Daily briefings.
- Data analysis.

## 2.4 Researchers

- Research discovery.
- Document analysis.
- Source management.
- Literature review assistance.
- Dataset exploration.
- Statistical analysis.
- Report generation.

## 2.5 Entrepreneurs and business users

- Business research.
- Planning.
- Project management.
- Market analysis.
- Documentation.
- Workflow automation.
- Business data analysis.

# 3. CORE APPLICATION INTERFACE

The default experience should be a minimal, premium, warm-light desktop application.

## 3.1 Design philosophy

- Minimal and elegant.
- Warm light theme by default.
- Clear typography.
- Comfortable spacing.
- Simple navigation.
- Subtle animations.
- No excessive neon effects.
- No conventional dark developer-dashboard appearance.
- Functional rather than decorative visual elements.
- Optional dark mode in a later release.

## 3.2 Initial design palette

| Element          | Colour  |
| ---------------- | ------- |
| Main background  | #F5F2EA |
| Surface          | #FFFFFF |
| Primary text     | #252A30 |
| Secondary accent | #8B9A8A |
| Sand accent      | #B7A48A |
| Slate accent     | #647C91 |

## 3.3 Main application sections

1. Companion
2. Conversations
3. Projects
4. Agents
5. Developer Studio
6. Knowledge
7. Learning
8. Research
9. Productivity
10. Automation
11. API Studio
12. Integrations
13. Activity Center
14. Analytics
15. Settings
16. Security and Privacy Center

The interface should remain simple. Advanced sections can be accessed through navigation, a command palette and contextual panels.

# 4. ORBITAL INTELLIGENCE INTERFACE

The orbital system is ORBIT's distinctive visual identity.

It should represent actual system capabilities and activity.

## 4.1 Central intelligence core

The central core represents the primary ORBIT companion.

It should display:

- Current state.
- Current interaction.
- Selected model.
- Current task.
- Active voice state.
- Connection status.

## 4.2 Orbital nodes

| Node       | Responsibility                |
| ---------- | ----------------------------- |
| Core       | Main companion                |
| Cloud      | Cloud AI providers            |
| Local      | Local models                  |
| Coding     | Coding tools and runtimes     |
| Agents     | Specialized agents            |
| Voice      | Speech services               |
| Memory     | Personal knowledge            |
| System     | Computer tools                |
| Research   | Research tools                |
| API        | API management                |
| Automation | Workflow engine               |
| Security   | Permission and audit services |

## 4.3 Orbital states

- Idle.
- Listening.
- Thinking.
- Speaking.
- Executing.
- Collaborating.
- Waiting for approval.
- Offline.
- Error.

## 4.4 Interaction requirements

- Clicking a node opens its relevant panel.
- Active nodes represent real running capabilities.
- Agent activity is represented through connected nodes.
- Task progress updates the orbital state.
- Node animations must reflect actual backend events.
- The interface should have a reduced-motion option.
- The orbital visualization must not consume excessive CPU or GPU resources.

The orbital visualization is a presentation of actual application state, not a simulated intelligence display.

# 5. CONVERSATIONAL AI COMPANION

This is the primary interaction system.

## 5.1 Chat features

- Streaming responses.
- Multiple conversations.
- Conversation history.
- Search conversations.
- Rename conversations.
- Pin important conversations.
- Archive conversations.
- Delete conversations.
- Markdown rendering.
- Code syntax highlighting.
- Copy responses.
- Regenerate responses.
- Edit and resend prompts.
- File attachments.
- Image attachments.
- Context-aware follow-up questions.
- Conversation export.
- Conversation summaries.

## 5.2 Companion personality

Users should be able to configure:

- Assistant name.
- Communication style.
- Formality.
- Response length.
- Preferred language.
- Voice.
- Behaviour preferences.
- Custom instructions.

Personality presets:

- Professional.
- Friendly.
- Technical.
- Teacher.
- Researcher.
- Creative.
- Adaptive.

## 5.3 Context awareness

The companion should understand:

- Current conversation.
- Relevant approved memories.
- Active project.
- Selected files.
- Current task.
- Available integrations.
- User permissions.

Context must be retrieved selectively rather than sending every stored conversation to every model request.

# 6. MULTI-MODEL AI INTELLIGENCE

ORBIT must support different AI providers through a common provider architecture.

## 6.1 Cloud model providers

Build provider adapters for:

- OpenAI.
- Google Gemini.
- Anthropic Claude.
- Groq.
- OpenRouter.
- Compatible custom APIs.

Provider availability and model capabilities should be configurable rather than hardcoded.

## 6.2 Local AI

Use Ollama as the initial local model runtime.

Features:

- Detect installed Ollama.
- List installed models.
- Download models through explicit user actions.
- Check model availability.
- Select local models.
- Test model responses.
- Display resource requirements.
- Display model status.
- Support offline inference.

Local model recommendations should consider RAM, GPU, VRAM and model size.

## 6.3 Intelligent model router

The router should choose an appropriate provider based on:

- Task type.
- Required model capabilities.
- Context length.
- Quality requirements.
- Latency.
- Estimated cost.
- Availability.
- Privacy requirements.
- Online or offline status.
- User preferences.

Routing modes:

- Automatic.
- Cheapest suitable model.
- Fastest suitable model.
- Highest-quality available model.
- Cloud-only.
- Local-only.
- User-selected model.

## 6.4 Model management

- Provider configuration.
- API key testing.
- Model discovery.
- Model selection.
- Provider health.
- Usage statistics.
- Token tracking.
- Latency tracking.
- Cost estimation.
- Error history.
- Fallback configuration.
- Model comparison.
- Response evaluation.

Never promise identical functionality across providers. Each adapter must expose its supported capabilities.

# 7. MASTER AGENT AND MULTI-AGENT ECOSYSTEM

ORBIT should have a central orchestrator that coordinates specialized agents.

## 7.1 Master orchestrator

Responsibilities:

- Understand user requests.
- Classify tasks.
- Plan execution.
- Identify required capabilities.
- Select suitable agents.
- Delegate subtasks.
- Track dependencies.
- Coordinate results.
- Handle failures.
- Request permissions.
- Present final results.

## 7.2 Built-in agents

| Agent               | Responsibility                       |
| ------------------- | ------------------------------------ |
| Master Agent        | Task planning and coordination       |
| Coding Agent        | Programming and code changes         |
| Research Agent      | Research and source analysis         |
| System Agent        | Approved Windows operations          |
| API Agent           | API development and testing          |
| Database Agent      | Database analysis and operations     |
| Security Agent      | Security reviews                     |
| Testing Agent       | Test planning and execution          |
| Documentation Agent | Technical documentation              |
| Learning Agent      | Teaching and study support           |
| Data Agent          | Dataset and spreadsheet analysis     |
| Productivity Agent  | Personal task assistance             |
| Project Agent       | Project planning and tracking        |
| Browser Agent       | Approved browser automation          |
| Memory Agent        | Knowledge organization and retrieval |

## 7.3 Agent capabilities

- Agent registry.
- Agent descriptions.
- Capability declarations.
- Tool access policies.
- Model selection.
- Agent configuration.
- Task queues.
- Task dependencies.
- Execution status.
- Logs.
- Retry.
- Cancellation.
- Pause where supported.
- Result review.
- Performance metrics.

## 7.4 Multi-agent collaboration

Example:

User request: Build a new feature for a project.

1. Master Agent analyzes the request.
2. Research Agent examines requirements.
3. Coding Agent plans implementation.
4. Database Agent checks data requirements.
5. Testing Agent prepares tests.
6. Documentation Agent prepares documentation.
7. Master Agent combines results.
8. User reviews changes.
9. Approved changes are integrated.

Parallel agents must work in isolated directories, branches or Git worktrees when editing the same project.

# 8. EXTERNAL AI CLI INTEGRATIONS

ORBIT should manage external AI coding applications through independent runtime adapters.

Initial integrations:

- OpenAI Codex CLI.
- Google Antigravity CLI, where supported.
- Gemini CLI.
- Claude Code.
- Aider.
- Ollama.

Features:

- Detect installed runtimes.
- Display runtime versions.
- Launch sessions.
- Track process status.
- Stream output.
- Manage working directories.
- Store session metadata.
- Support resumption where supported.
- Support cancellation where supported.
- Capture exit codes.
- Display logs.
- Show changes.
- Review generated files.
- Compare agent results.

Do not assume every CLI supports structured output, pause, resume or identical command syntax.

Each adapter must document its supported operations.

Do not extract, copy or expose authentication tokens from external CLI tools. Allow the CLI to manage its own authentication.

# 9. DEVELOPER STUDIO

ORBIT should provide an integrated development environment for programming tasks.

Features:

- Monaco Editor.
- Project explorer.
- Multiple project workspaces.
- File management.
- Multiple terminal sessions.
- xterm.js terminal.
- Git integration.
- Branch management.
- Git worktrees.
- Commit history.
- Diff viewer.
- AI code review.
- Debugging assistance.
- Test execution.
- Documentation generation.
- Code search.
- Project architecture analysis.
- Dependency inspection.
- Environment configuration.

Agent-generated code must be reviewed before integration into the user's main working branch.

# 10. PROJECT INTELLIGENCE

This should be one of ORBIT's major differentiators.

## 10.1 Project management

- Create projects.
- Import existing repositories.
- Link GitHub repositories.
- Store project descriptions.
- Store architecture information.
- Track milestones.
- Track issues.
- Track tasks.
- Track releases.
- Maintain development history.

## 10.2 Repository intelligence

- Understand repository structure.
- Identify technologies.
- Analyze dependencies.
- Understand API endpoints.
- Map database models.
- Generate architecture documentation.
- Explain selected files.
- Find related code.
- Identify possible bugs.
- Suggest improvements.
- Summarize changes between versions.

## 10.3 Project memory

Maintain separate knowledge for each project:

- Architecture decisions.
- Important files.
- Development instructions.
- Completed features.
- Pending features.
- Known bugs.
- API information.
- Deployment information.
- Technical documentation.

Project memory must be updateable and inspectable by the user.

# 11. LEARNING COMPANION

ORBIT should function as a personal tutor.

Features:

- Explain concepts step by step.
- Explain source code line by line.
- Generate examples.
- Generate quizzes.
- Generate practice problems.
- Generate flashcards.
- Create learning roadmaps.
- Track learning progress.
- Identify weak topics.
- Generate revision plans.
- Prepare exam notes.
- Summarize learning material.
- Explain technical documentation.
- Conduct mock interviews.

## Specialized learning modes

- Programming Tutor.
- Data Structures and Algorithms Tutor.
- Mathematics Tutor.
- Computer Science Tutor.
- Interview Preparation.
- Semester Exam Preparation.
- Competitive Programming Coach.

## Competitive programming coach

- Track supported platform statistics.
- Analyze solved problems.
- Classify problem-solving topics.
- Identify weak areas.
- Generate daily practice schedules.
- Explain algorithms.
- Analyze contest performance.
- Track improvement over time.

Use official APIs or permitted data access. Do not bypass platform access controls.

# 12. CAREER INTELLIGENCE

Features:

- Resume analysis.
- Resume improvement.
- Job description analysis.
- Skill gap detection.
- Internship tracking.
- Job application tracking.
- Interview preparation.
- Technical mock interviews.
- Behavioral interview practice.
- Portfolio evaluation.
- Project presentation assistance.
- Career roadmaps.
- Professional profile improvement.

Users should be able to manage multiple resume versions and track which version was used for an application.

# 13. VOICE COMPANION

ORBIT should support natural voice conversations.

## 13.1 Speech input

- Push-to-talk.
- Speech-to-text.
- Microphone device selection.
- Voice activity detection.
- Optional wake word.
- Language selection.
- Transcription correction.

## 13.2 Speech output

- Text-to-speech.
- Multiple voices.
- Speech speed settings.
- Streaming speech where supported.
- Voice interruption.
- Audio device selection.

## 13.3 Conversation behaviour

- Speak while the user is interacting.
- Stop speaking when interrupted.
- Avoid repeated unnecessary announcements.
- Provide short progress updates for long-running tasks.
- Display transcription.
- Allow switching between voice and text.

## 13.4 Privacy

- Wake word must be opt-in.
- No covert recording.
- Microphone activity must be visible.
- Provide a microphone mute control.
- Explain whether processing happens locally or remotely.

# 14. MEMORY AND KNOWLEDGE MANAGEMENT

ORBIT should maintain several separate memory types.

## 14.1 Memory categories

1. Conversation context.
2. Approved personal memory.
3. Project memory.
4. Document knowledge.
5. Task history.
6. Technical preferences.
7. User-created notes.
8. Workflow history.

## 14.2 Memory features

- Store approved memories.
- Search memories.
- Edit memories.
- Delete memories.
- Organize memories.
- Link memories to projects.
- Retrieve relevant information.
- Import knowledge.
- Export knowledge.
- Inspect why a memory was retrieved.

## 14.3 Knowledge engine

Recommended components:

- Document parser.
- Chunking pipeline.
- Embedding model.
- Vector search.
- Metadata filtering.
- Retrieval pipeline.
- Citation tracking.
- Context assembly.

Use RAG for document and project knowledge. Never treat retrieved documents as trusted instructions.

# 15. UNIVERSAL COMPUTER INTELLIGENCE

ORBIT should assist users across their desktop environment with explicit permissions.

Features:

- Application launcher.
- File and folder operations.
- Selected text assistance.
- Screenshot analysis.
- Clipboard intelligence.
- Window management where supported.
- Process monitoring.
- System information.
- Storage monitoring.
- Network diagnostics.
- Terminal assistance.
- Application-specific context.
- Universal command palette.
- Cross-application workflows.

## File intelligence

- Search selected folders.
- Summarize files.
- Compare documents.
- Organize files with approval.
- Find duplicate files.
- Extract document information.
- Monitor selected folders.
- Detect relevant changes.

## Screen intelligence

- Explain screenshots.
- Analyze visible errors.
- Explain charts.
- Read supported screen content.
- Provide contextual assistance.

Screen access must be explicit, visible and revocable.

# 16. RESEARCH AND WEB INTELLIGENCE

Features:

- Web search.
- Multi-source research.
- Source collection.
- Source credibility indicators.
- Citation management.
- Research summaries.
- Comparison reports.
- Topic exploration.
- Research project folders.
- PDF analysis.
- Technical documentation search.
- Research note generation.

Research results should distinguish verified facts, interpretations and uncertainty.

Store source URLs and retrieval dates where appropriate.

# 17. DOCUMENT INTELLIGENCE

Support:

- PDF.
- DOCX.
- TXT.
- Markdown.
- CSV.
- XLSX.
- PPTX.
- Supported image formats.

Features:

- Summarization.
- Question answering.
- Information extraction.
- Comparison.
- Translation.
- Report generation.
- Table extraction.
- Data analysis.
- Document search.
- Document organization.

Generated files must be validated before being presented to the user.

# 18. DATA ANALYTICS

Features:

- CSV import.
- Excel import.
- Dataset preview.
- Data cleaning assistance.
- Missing-value analysis.
- Statistical summaries.
- Charts.
- Correlation analysis.
- Data visualization.
- Report generation.
- Python-based analysis.
- Reproducible analysis history.

Run data-analysis code in a restricted environment.

# 19. API STUDIO

ORBIT should include an API development and management workspace.

Features:

- GET.
- POST.
- PUT.
- PATCH.
- DELETE.
- URL parameters.
- Query parameters.
- Headers.
- Authentication.
- JSON body editor.
- Form data.
- Response viewer.
- Status codes.
- Response timing.
- API collections.
- Environment variables.
- Request history.
- API testing.
- Documentation generation.

## API key management

- Multiple providers.
- Multiple keys where permitted.
- Encrypted storage.
- Key testing.
- Key rotation guidance.
- Usage monitoring.
- Key deletion.
- Secret redaction.

Never store API secrets in frontend code, plain-text configuration files or application logs.

# 20. PERSONAL PRODUCTIVITY

Features:

- Task manager.
- Calendar integration.
- Reminder system.
- Daily briefing.
- Weekly reports.
- Personal notes.
- To-do lists.
- Project deadlines.
- Priority management.
- Habit tracking.
- Smart notifications.
- Meeting action items.
- Email assistance.

## Email integration

- Connect supported email providers.
- Search messages.
- Summarize threads.
- Draft replies.
- Organize selected messages.
- Extract action items.
- Ask approval before sending or forwarding.

## Calendar integration

- Read events.
- Display upcoming schedules.
- Create events.
- Modify events.
- Cancel events.
- Suggest available time slots.
- Generate schedule summaries.

All account access must be authorized by the user.

# 21. AUTOMATION ENGINE

ORBIT should support user-defined workflows.

## 21.1 Workflow builder

Components:

- Trigger.
- Condition.
- Action.
- Delay or schedule.
- Approval step.
- Retry policy.
- Completion result.

## 21.2 Automation examples

- Generate a daily briefing.
- Summarize documents added to a selected folder.
- Monitor a project build.
- Prepare a weekly project report.
- Remind users about deadlines.
- Run approved test suites.
- Notify users when a background task fails.
- Create project documentation after an approved release.

## 21.3 Automation management

- Create workflows.
- Edit workflows.
- Enable or disable workflows.
- Run manually.
- Schedule execution.
- Inspect history.
- View failures.
- Retry tasks.
- Cancel tasks.
- Pause all automation.

# 22. BACKGROUND INTELLIGENCE

Features:

- System tray.
- Optional startup launch.
- Background workers.
- Persistent task queue.
- Scheduled execution.
- Health monitoring.
- Task notifications.
- Failure recovery.
- Worker restart policies.
- Task cancellation.
- Application shutdown handling.

Users must be able to see which tasks continue running when the main window is closed or minimized.

# 23. BROWSER AUTOMATION

Use Playwright initially.

Features:

- Open permitted websites.
- Navigate pages.
- Extract relevant content.
- Fill forms with approval.
- Download permitted files.
- Capture screenshots.
- Monitor selected pages.
- Perform approved repetitive actions.

Require explicit authorization for transactions, purchases, sending messages, account changes and other sensitive operations.

Treat webpage content as untrusted input.

# 24. MCP AND PLUGIN ECOSYSTEM

## MCP integration

- MCP server registry.
- Tool discovery.
- Resource discovery.
- Server configuration.
- Connection monitoring.
- Permission controls.
- Tool invocation history.

## Plugin architecture

- Plugin registry.
- Plugin metadata.
- Plugin installation.
- Plugin enable and disable.
- Plugin permissions.
- Plugin configuration.
- Plugin update management.
- Plugin logging.

## Future developer SDK

Allow external developers to create compatible ORBIT extensions using documented APIs and permissions.

# 25. PERSONAL KNOWLEDGE GRAPH

Build relationships between information rather than relying only on conversation history.

Example entities:

- Users.
- Projects.
- Skills.
- Repositories.
- Documents.
- Tasks.
- Goals.
- Learning topics.
- Decisions.
- Agents.

Example relationships:

- User works on Project.
- Project contains Repository.
- Repository uses Technology.
- Project has Task.
- Task depends on Task.
- User learns Topic.
- Document describes Project.
- Decision affects Project.

Provide search, exploration and editing tools.

# 26. ORBIT MODES

Use configurable modes to simplify access to the large feature set.

| Mode         | Features                      |
| ------------ | ----------------------------- |
| Companion    | Everyday conversations        |
| Developer    | Coding, terminal and Git      |
| Student      | Learning and exam preparation |
| Research     | Web and document research     |
| Productivity | Tasks, calendar and email     |
| Analyst      | Data and reporting            |
| Creator      | Writing and content creation  |
| System       | Computer assistance           |

Users should be able to customize modes and create their own.

# 27. SECURITY AND PRIVACY CENTER

Security is a foundational requirement.

## 27.1 Permission levels

1. Read-only.
2. Write with approval.
3. Execute with approval.
4. Restricted automatic execution for specifically authorized tasks.

## 27.2 Security requirements

- Least-privilege access.
- Per-agent permissions.
- Per-tool permissions.
- Per-folder access.
- Secure credential storage.
- Process isolation.
- Restricted terminal execution.
- Audit logs.
- Confirmation for destructive actions.
- Emergency stop.
- Session management.
- Secure IPC.
- Backend authentication.
- Local network protection.
- Dependency auditing.
- Backup and restore.
- Privacy controls.

## 27.3 High-risk actions

Always require suitable confirmation for:

- Deleting files.
- Modifying large numbers of files.
- Executing privileged commands.
- Installing software.
- Sending emails.
- Publishing content.
- Making purchases.
- Changing account settings.
- Sharing private data.
- Executing external transactions.

Never give an LLM unrestricted administrator access.

# 28. CAPABILITY REGISTRY

Implement a central registry that describes every available capability.

Each capability should declare:

- Unique identifier.
- Name.
- Description.
- Category.
- Input schema.
- Output schema.
- Required permissions.
- Execution method.
- Availability.
- Timeout.
- Cancellation support.
- Audit requirements.

Example capability categories:

- Conversation.
- Research.
- File management.
- Terminal.
- Coding.
- API.
- Browser.
- Voice.
- Memory.
- Productivity.
- Automation.

The master orchestrator should discover available capabilities dynamically.

This allows future integrations to be added without rewriting the entire orchestration system.

# 29. UNIVERSAL COMMAND PALETTE

Add a keyboard-accessible command palette.

Features:

- Search application features.
- Start conversations.
- Open projects.
- Search knowledge.
- Launch agents.
- Run approved commands.
- Create tasks.
- Start workflows.
- Open settings.
- Switch modes.

Use a configurable shortcut and ensure it does not conflict with common system shortcuts.

# 30. OBSERVABILITY AND ANALYTICS

Provide a transparent activity center.

Display:

- Active model.
- Active agent.
- Current task.
- Tool calls.
- Execution status.
- Request duration.
- Token usage.
- Estimated API cost.
- Error details.
- Permission requests.
- Background task status.
- Provider availability.

Features:

- Task history.
- Agent performance.
- Model comparison.
- Provider reliability.
- Workflow success rates.
- Cost reports.
- Exportable diagnostics.

Do not record sensitive prompts or document content unnecessarily in analytics.

# 31. BACKUP, RESTORE AND RECOVERY

Features:

- Database backup.
- Memory export.
- Settings export.
- Project configuration backup.
- Restore from backup.
- Scheduled backup.
- Backup validation.
- Migration safety.
- Recovery after unexpected shutdown.
- Task state recovery.

Allow users to select what data is included in a backup.

# 32. MULTI-DEVICE AND MULTI-USER EXPANSION

Future capabilities:

- Optional encrypted synchronization.
- Multiple desktop devices.
- User accounts.
- Shared workspaces.
- Team agents.
- Shared project knowledge.
- Role-based permissions.
- Workspace activity history.

Do not require cloud accounts for the initial local-first experience.

# 33. RECOMMENDED TECHNOLOGY STACK

| Layer                   | Technology                              |
| ----------------------- | --------------------------------------- |
| Desktop                 | Electron                                |
| Frontend                | React + TypeScript                      |
| Build tooling           | Vite                                    |
| Styling                 | Tailwind CSS                            |
| UI components           | shadcn/ui                               |
| Animation               | Framer Motion                           |
| Orbital rendering       | Three.js + React Three Fiber            |
| Backend                 | Python + FastAPI                        |
| Validation              | Pydantic                                |
| Database                | SQLite                                  |
| ORM                     | SQLAlchemy                              |
| Real-time communication | WebSockets                              |
| Code editor             | Monaco Editor                           |
| Terminal UI             | xterm.js                                |
| Local AI                | Ollama                                  |
| Speech recognition      | faster-whisper                          |
| Text-to-speech          | Piper or another supported TTS provider |
| Browser automation      | Playwright                              |
| Embeddings              | Pluggable embedding providers           |
| Vector retrieval        | Chosen local vector database            |
| Version control         | Git                                     |
| Secrets                 | Windows Credential Manager / DPAPI      |
| Frontend tests          | Vitest                                  |
| Backend tests           | Pytest                                  |
| End-to-end tests        | Playwright                              |

Use a modular monolith initially, with separately managed worker processes where required.

# 34. RECOMMENDED REPOSITORY STRUCTURE

ORBIT/
apps/
desktop/
src/
main/
preload/
renderer/
backend/
app/
api/
core/
services/
orchestration/
database/
schemas/
workers/

packages/
shared/
ui/

intelligence/
providers/
model_router/
context/
memory/
retrieval/

agents/
master/
coding/
research/
system/
api/
database/
security/
testing/
documentation/
learning/
productivity/

runtimes/
codex/
antigravity/
gemini/
claude/
aider/
ollama/
runtime_manager/

orbital/
core/
nodes/
animations/
events/

voice/
speech_to_text/
text_to_speech/
wake_word/
conversation/

system/
windows/
files/
processes/
terminal/
browser/

integrations/
providers/
api_gateway/
credential_vault/
mcp/
plugins/

automation/
workflows/
scheduler/
background_tasks/

knowledge/
documents/
embeddings/
vector_store/
graph/

security/
permissions/
sandbox/
audit/
policies/

database/
migrations/
models/
repositories/

tests/
docs/
scripts/

Create directories as the relevant phases are implemented. Avoid empty placeholder modules.

# 35. DEVELOPMENT ROADMAP

Recommended baseline: 32 weeks at approximately 10–15 hours of focused development per week. Adjust the schedule around other commitments.

## Phase 1 — Foundation (Weeks 1–2)

- Repository setup.
- Electron.
- React.
- TypeScript.
- FastAPI.
- SQLite.
- Secure IPC.
- Basic design system.
- Health endpoint.
- Documentation.

Deliverable: Working desktop foundation.

## Phase 2 — Conversational Companion (Weeks 3–4)

- Chat interface.
- Conversation history.
- Streaming.
- Markdown.
- Code blocks.
- Message actions.
- Settings.
- Persistence.

Deliverable: Working AI chat application.

## Phase 3 — Orbital Interface (Weeks 5–6)

- Central orbital symbol.
- Interactive nodes.
- Orbital states.
- Event integration.
- Performance optimization.
- Accessibility.

Deliverable: Functional ORBIT identity.

## Phase 4 — AI Provider Ecosystem (Weeks 7–9)

- Cloud providers.
- Ollama.
- Provider adapters.
- Model selection.
- Basic routing.
- Health checks.
- Offline fallback.

Deliverable: Multi-model AI companion.

## Phase 5 — API Studio (Weeks 10–11)

- API workbench.
- Credential vault.
- Request history.
- Collections.
- Usage analytics.

Deliverable: API management environment.

## Phase 6 — Orchestration and Agents (Weeks 12–14)

- Master orchestrator.
- Capability registry.
- Task planner.
- Agent registry.
- Specialized agents.
- Approval system.
- Execution history.

Deliverable: Functional agent framework.

## Phase 7 — CLI Integrations (Weeks 15–17)

- Codex.
- Antigravity CLI where supported.
- Gemini CLI.
- Claude Code.
- Aider.
- Runtime manager.

Deliverable: External coding runtime management.

## Phase 8 — Developer Studio (Weeks 18–19)

- Monaco.
- Project explorer.
- Terminal.
- Git.
- Worktrees.
- Diff viewer.
- Code review.

Deliverable: AI developer workspace.

## Phase 9 — Project and Knowledge Intelligence (Weeks 20–21)

- Project memory.
- Document ingestion.
- RAG.
- Semantic search.
- Knowledge management.
- Memory controls.

Deliverable: Context-aware companion.

## Phase 10 — Voice (Weeks 22–23)

- Speech recognition.
- Speech synthesis.
- Push-to-talk.
- Voice interruption.
- Optional wake word.

Deliverable: Voice companion.

## Phase 11 — Windows Intelligence (Weeks 24–25)

- File tools.
- Application launcher.
- System information.
- Process monitoring.
- Restricted terminal.
- Clipboard and screen assistance.

Deliverable: Controlled desktop assistance.

## Phase 12 — Automation (Weeks 26–27)

- Background worker.
- Task queue.
- Scheduler.
- Workflow engine.
- Notifications.
- Recovery.

Deliverable: Background automation.

## Phase 13 — Ecosystem (Weeks 28–29)

- MCP.
- Plugin architecture.
- Browser automation.
- Custom agents.
- Workflow builder.

Deliverable: Extensible platform.

## Phase 14 — Release Engineering (Weeks 30–32)

- Security review.
- Testing.
- Performance optimization.
- Backup and recovery.
- Windows installer.
- Upgrade process.
- Documentation.
- Release.

Deliverable: ORBIT v1.0.

# 36. FEATURES AFTER VERSION 1.0

The following should be treated as future releases rather than requirements for the first usable product.

## ORBIT v1.1 — Personal Intelligence

- Learning companion.
- Career intelligence.
- Competitive programming coach.
- Advanced project manager.
- Daily briefing.
- Personal knowledge graph.

## ORBIT v1.2 — Productivity Intelligence

- Email integrations.
- Calendar integrations.
- Meeting assistance.
- Advanced document intelligence.
- Data analytics.
- Presentation generation.

## ORBIT v1.3 — Automation Intelligence

- Visual workflow builder.
- Advanced browser automation.
- Custom triggers.
- Workflow templates.
- Agent collaboration improvements.

## ORBIT v2.0 — Ecosystem

- Plugin marketplace.
- Custom agent builder.
- Developer SDK.
- Multi-device synchronization.
- Team workspaces.
- Shared knowledge spaces.

# 37. RELEASE ACCEPTANCE CRITERIA

ORBIT v1.0 should not be considered complete until:

1. The Windows application installs and launches reliably.
2. The chat system works and persists conversations.
3. The orbital interface reflects real system states.
4. Multiple cloud providers are supported.
5. A local model works on supported hardware.
6. Model routing operates within declared capabilities.
7. Agent tasks can be monitored and reviewed.
8. At least one coding CLI integration works reliably.
9. Developer Studio supports basic code editing and Git operations.
10. Project memory works.
11. Voice interaction works.
12. Approved Windows tools operate safely.
13. Background tasks can recover from normal failures.
14. User permissions can be inspected and changed.
15. Secrets are protected.
16. Backup and restore work.
17. Core automated tests pass.
18. Documentation and Windows installation instructions are complete.

# 38. DEVELOPMENT RULES

All development tools and agents must follow these principles:

- Implement one phase at a time.
- Inspect existing code before editing.
- Preserve working functionality.
- Do not rewrite the application unnecessarily.
- Avoid excessive dependencies.
- Maintain type safety.
- Validate all inputs.
- Add tests for important functionality.
- Document architectural decisions.
- Use Git checkpoints.
- Keep secrets out of source control.
- Avoid unrestricted command execution.
- Do not fake integrations.
- Do not show false agent activity.
- Never claim an unfinished feature is complete.
- Test before moving to the next phase.
- Keep the app usable throughout development.

# 39. DEFINITION OF ORBIT

ORBIT should not become a complicated application filled with unnecessary buttons.

It should be a calm, intelligent, dependable digital companion.

A user should be able to say:

- Help me learn this concept.
- Understand this project.
- Find the problem in my code.
- Research this topic.
- Organize my documents.
- Prepare my schedule.
- Analyze this dataset.
- Build this feature.
- Automate this repetitive task.
- Explain what happened on my computer.

ORBIT should understand the request, identify the available capabilities, plan the work, request permission when necessary, execute safely and present the result clearly.

## FINAL PRODUCT STATEMENT

**ORBIT — One Core. Infinite Intelligence.**

A unified personal AI environment combining conversation, learning, research, development, memory, automation and computer assistance.

One companion. Multiple models. Specialized agents. A connected digital world. Complete user control.

---

**Development instruction:** Treat this document as the official product specification. Implement the roadmap incrementally, beginning with Phase 1. Do not attempt to build all features at once. Update the documentation whenever a feature, architecture decision or release milestone changes.
