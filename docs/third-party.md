# Источники

Сторонние обвязки целиком не ставились. Взяты отдельные идеи, тексты переписаны под правила harness. Версии сверены 2026-11-23.

| Откуда | Версия | Лицензия | Что взято | Куда легло |
| --- | --- | --- | --- | --- |
| [Superpowers](https://github.com/obra/superpowers) | 7.0.2, коммит `22f0b46` | MIT, © 2025 Jesse Vincent | test-driven-development: сначала падающий тест | `plugin/skills/testing/SKILL.md` |
| | | | systematic-debugging: гипотеза и воспроизведение до фикса, стоп после трёх попыток | `plugin/skills/testing/repro-ladder.md`, `plugin/skills/flow/flows/bugfix.md`, роль `developer` |
| | | | verification-before-completion: нет слова «готово» без свежего прогона | `plugin/skills/verify/SKILL.md`, хук `stop-verify.mjs` |
| | | | receiving-code-review: проверять до исправления, отвечать доводом | `plugin/skills/external-review/SKILL.md` |
| | | | writing-plans: план перед работой, урезан до пересказа | `plugin/skills/flow/templates/retelling.md` |
| | | | using-superpowers: хук на старте сессии вставляет короткие правила | `plugin/hooks/session-start.mjs`, `plugin/hooks/core-rules.md` |
| | | | writing-skills: «red flags» и выбор формы правила | стоп-сигналы в ролях `developer` и скилле `testing` |
| | ветка `main`, сверено 2026-12-24 | | subagent-driven-development, requesting-code-review: объяснение автора не доказательство; план не потолок; список «Не судил»; ревьюеру не задают рамку; ревью всей ветки; у каждой находки исход | `plugin/skills/review/SKILL.md`, `plugin/skills/flow/SKILL.md`, разделы «Раздача работы» и «Ревью» |
| [Spec Kit](https://github.com/github/spec-kit) | 1.4.4.dev0, коммит `a4d5712` | MIT, © GitHub, Inc. | constitution-template: набор разделов файла принципов | `plugin/skills/docs-sync/templates/AGENTS.md` |
| [Conduct](https://github.com/twbrandon7/spec-kit-conduct-ext) (расширение Spec Kit) | 1.0.1 | MIT | Фазы через саб-агентов, чтобы не засорять контекст | карточка задачи: `plugin/skills/flow/templates/card.md` |
| [BMAD](https://github.com/bmad-code-org/BMAD-METHOD) | коммит `e435a22` | MIT, © 2025 BMad Code, LLC | Только для сверки: лёгкий путь для мелких задач | уже есть как правка без ролей |
| [pstack](https://github.com/cursor/plugins/tree/main/pstack) | 0.15.48, коммит `ca782ed`, сверено 2026-11-24 | MIT, © 2026 Lauren Tan | correct, reflect: правка предлагается с уровнем, который её держит, текст — последним; разовое отбрасывается | `plugin/skills/journal/SKILL.md`, раздел «Разбор» |
| | | | session-pickup: решения прежнего агента не пересматривать, его «проходит» — не доказательство | `plugin/skills/flow/SKILL.md`, передача роли |
| | | | poteto-mode, правила ответа: у утверждения доказательство или пометка | `plugin/skills/flow/templates/report.md` |
| | | | autopilot-full, swarm, shipping: блокирует только реальный вред; всё доказанное — за один круг; вердикт к патчу, а не к коммиту | `plugin/skills/review/SKILL.md`, `plugin/skills/flow/SKILL.md`, раздел «Ревью» |
| | | | attack-the-premise: в тупике проверить общую предпосылку попыток, а не писать ещё одну правку | `plugin/skills/flow/SKILL.md`, раздел «Когда звать пользователя» |
| Личный скилл `code-reviewer` | — | — | Политика доказательств, эвристики логики, глубина контекста | `plugin/skills/review/` |

Не взято: brainstorming из Superpowers как обязательный шаг, полный цикл Spec Kit, BMAD целиком. Из pstack — пока всё остальное: см. `docs/decisions.md`, 2026-11-24.
