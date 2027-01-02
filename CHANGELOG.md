# Changelog

## Unreleased

### Added

* **models:** `SLM_PIN_COEXIST`, a comma-separated list of Ollama models the pinning check never unloads, for a model kept loaded beside slm-gate's pair (such as a local coding agent). `models:check` reports each one's loaded size and warns when the pair and these models do not fit in memory together.

### Changed

* **models:** the model gate's minute check no longer warms slm-gate's models. It loads them once at start; after that, a missing model loads on slm-gate's next call, and the minute check only unloads models that are neither slm-gate's nor listed in `SLM_PIN_COEXIST`.

### Fixed

* **mcp-gate:** a local-model failure note (`# Note` with `[resolver_*]` or `[distill_*]`) is returned only to the call where the failure happened and is no longer stored in the conditioning or semantic cache. Before, one brief Ollama outage was replayed on every later cache hit as "the local model could not be reached". Opening the ledger now deletes cached rows that an earlier build stored with such a note.

## [2.0.3](https://github.com/zenithfoundry/slm-gate/compare/v2.0.2...v2.0.3) (2027-01-02)


### Bug Fixes

* **mcp-gate:** ask no open questions for a call that states no task ([e2f3af7](https://github.com/zenithfoundry/slm-gate/commit/e2f3af79e25a12a3316bf70c920a54f96031abf3))
* **mcp-gate:** ask no open questions for a call that states no task ([e257eba](https://github.com/zenithfoundry/slm-gate/commit/e257ebadb3dbe0faeed65fe379f66241c27a46a8))

## [2.0.2](https://github.com/zenithfoundry/slm-gate/compare/v2.0.1...v2.0.2) (2026-12-30)


### Bug Fixes

* **deps:** bump actions/create-github-app-token from 3.4.0 to 3.5.0 ([c4108c1](https://github.com/zenithfoundry/slm-gate/commit/c4108c14bbda28a378e6a099902aa726bec59d0c))
* **deps:** bump actions/create-github-app-token from 3.4.0 to 3.5.0 ([783ee2d](https://github.com/zenithfoundry/slm-gate/commit/783ee2db50bdefda6da10ae834a4fd398f7716a0))
* **deps:** bump actions/upload-pages-artifact from 5.0.0 to 5.0.1 ([e497c36](https://github.com/zenithfoundry/slm-gate/commit/e497c361a8b474f0c31291083b375af87462c374))
* **deps:** bump actions/upload-pages-artifact from 5.0.0 to 5.0.1 ([a510da8](https://github.com/zenithfoundry/slm-gate/commit/a510da8d21a592dee10dd5d415a8d09690519c08))
* **deps:** bump github/codeql-action/analyze from 4.39.6 to 4.39.7 ([437f89f](https://github.com/zenithfoundry/slm-gate/commit/437f89fb2d3beaa97688f1c78b5cc2f44612c699))
* **deps:** bump github/codeql-action/analyze from 4.39.6 to 4.39.7 ([95b7fea](https://github.com/zenithfoundry/slm-gate/commit/95b7fea26c02f59214b68faaa97b55211a07700f))
* **deps:** bump github/codeql-action/upload-sarif from 4.39.6 to 4.39.7 ([64cc30d](https://github.com/zenithfoundry/slm-gate/commit/64cc30dcc4b31fec82365df6b29aad3eb677c188))
* **deps:** bump github/codeql-action/upload-sarif from 4.39.6 to 4.39.7 ([7208ade](https://github.com/zenithfoundry/slm-gate/commit/7208ade4e18a9ab3d95332c3e992e8575ad63944))
* **deps:** bump googleapis/release-please-action from 5.0.1 to 5.0.4 ([30e9ae5](https://github.com/zenithfoundry/slm-gate/commit/30e9ae5bfb3243f6712b9a768635f329e9f5c371))
* **deps:** bump googleapis/release-please-action from 5.0.1 to 5.0.4 ([879f4fd](https://github.com/zenithfoundry/slm-gate/commit/879f4fdf97e82c040c681bdd570496a08894cfb2))
* **deps:** bump hono from 4.13.22 to 4.13.28 ([7d4502a](https://github.com/zenithfoundry/slm-gate/commit/7d4502afa936c9cd00a5f50a28de2ce0752e524e))
* **deps:** bump hono from 4.13.22 to 4.13.28 ([198bd82](https://github.com/zenithfoundry/slm-gate/commit/198bd8251e92b867f78e1e171e81c268ae3ce158))
* **deps:** bump tar from 8.1.12 to 8.2.3 ([a6406ea](https://github.com/zenithfoundry/slm-gate/commit/a6406eaf1aa256f7413e97eb52b4b67adaca8846))
* **deps:** bump tar from 8.1.12 to 8.2.3 ([a47cc2a](https://github.com/zenithfoundry/slm-gate/commit/a47cc2af4435e244ebbd0d311d33c41d9c47ecd5))
* **deps:** bump the minor-and-patch group with 2 updates ([b36afc5](https://github.com/zenithfoundry/slm-gate/commit/b36afc59720c78f6fdb8898d4415222c3bc88426))
* **deps:** bump the minor-and-patch group with 2 updates ([e4189e1](https://github.com/zenithfoundry/slm-gate/commit/e4189e1ad0da442ca9785c01d5f560ce4c785730))

## [2.0.1](https://github.com/zenithfoundry/slm-gate/compare/v2.0.0...v2.0.1) (2026-12-21)


### Bug Fixes

* ship the [@2](https://github.com/2) npx pins and the v2 docs in the npm package ([9b4bf0e](https://github.com/zenithfoundry/slm-gate/commit/9b4bf0e64b6db7ccf459d3827a43c65621aedc22))
* ship the [@2](https://github.com/2) npx pins and the v2 docs in the npm package ([3c8c127](https://github.com/zenithfoundry/slm-gate/commit/3c8c1275d223cb75f779f3245236388edb84cca6))

## [2.0.0](https://github.com/zenithfoundry/slm-gate/compare/v1.7.1...v2.0.0) (2026-12-21)


### ⚠ BREAKING CHANGES

* two settings that used to start now stop the gate at start-up, each with a message that names the setting, where it was set and the fix: MCP_GATE_TRANSPORT=http without LLM_GATE_CLIENT_TOKEN, and CLOUD_API_KEY with a plain-http CLOUD_BASE_URL (or OLLAMA_HOST with SLM_PROVIDER=openai) on another computer. A relative LEDGER_PATH is refused: the gates still serve, but record nothing until it is a full path or blank (start-up and `doctor` say so).

### Features

* **mcp-gate:** pass the toolbox's messages through, and recover when it stops ([94313d6](https://github.com/zenithfoundry/slm-gate/commit/94313d66cd085ac9ad77e2395613dee9279b78c2))
* security and robustness fixes from the 2026-12-20 audit ([f88248c](https://github.com/zenithfoundry/slm-gate/commit/f88248cb0278e41210c852a3d0a2ab90bf96cb4d))


### Bug Fixes

* close the remaining audit items before 2.0.0 ([c9f3915](https://github.com/zenithfoundry/slm-gate/commit/c9f391524070e823747b73c32af4377ea65b103f))
* **dashboard:** report failed publishes, add a daily launchd installer, pin checkout to Node 26 ([8987fe4](https://github.com/zenithfoundry/slm-gate/commit/8987fe44ed84f9e19e3a498f716c116de6130528))
* **dashboard:** report failed publishes, add a daily launchd installer, pin checkout to Node 26 ([3d5004c](https://github.com/zenithfoundry/slm-gate/commit/3d5004c1f4952b7f6587ca73fe30d0c7a51e287e))
* **ledger:** a ledger problem never costs a tool result; new ledgers are private ([5cf671a](https://github.com/zenithfoundry/slm-gate/commit/5cf671a634ebbccd188ad0bc56ca756ef855e838))
* **setup:** gate stop waits until the port is free; port checks never reuse a connection ([8ab6a72](https://github.com/zenithfoundry/slm-gate/commit/8ab6a72dc131fd47f0a6feb2cae53acec50be697))
* **utils:** scan long lines in linear time ([b07f7f1](https://github.com/zenithfoundry/slm-gate/commit/b07f7f1f6ad0ab4061b0097d1e14127ed57f0c15))

## [1.7.1](https://github.com/zenithfoundry/slm-gate/compare/v1.7.0...v1.7.1) (2026-12-20)


### Bug Fixes

* **deps:** bump actions/setup-node from 7.1.0 to 7.2.0 ([73a6110](https://github.com/zenithfoundry/slm-gate/commit/73a6110603b57f36d03d6b4284741c0d7b5c32d9))
* **deps:** bump actions/setup-node from 7.1.0 to 7.2.0 ([98d5386](https://github.com/zenithfoundry/slm-gate/commit/98d5386564c3782d7bbc436e0cc08ee9babb37e4))
* **deps:** bump github/codeql-action/analyze from 4.39.5 to 4.39.6 ([0fb2d00](https://github.com/zenithfoundry/slm-gate/commit/0fb2d0087546e997624dda5f1f6dbc9e02f446e8))
* **deps:** bump github/codeql-action/analyze from 4.39.5 to 4.39.6 ([934eea6](https://github.com/zenithfoundry/slm-gate/commit/934eea6a82039d2c85218ab6dca9a7763f4f81cc))
* **deps:** bump github/codeql-action/init from 4.39.5 to 4.39.6 ([bf87a18](https://github.com/zenithfoundry/slm-gate/commit/bf87a1803add7679e4db6d843c5f0043471d708f))
* **deps:** bump github/codeql-action/init from 4.39.5 to 4.39.6 ([bdea924](https://github.com/zenithfoundry/slm-gate/commit/bdea924f4a60d756b2df46d5b114904d996e8e13))
* **deps:** bump github/codeql-action/upload-sarif from 4.39.5 to 4.39.6 ([7154289](https://github.com/zenithfoundry/slm-gate/commit/7154289f9db1371e22e821e39041cc3d2d0030b2))
* **deps:** bump github/codeql-action/upload-sarif from 4.39.5 to 4.39.6 ([98b2ec6](https://github.com/zenithfoundry/slm-gate/commit/98b2ec6901d365741daf2c34b7faad58ee5e7b78))
* **deps:** bump googleapis/release-please-action from 5.0.0 to 5.0.1 ([136b245](https://github.com/zenithfoundry/slm-gate/commit/136b245a0746d2755d08b7b6870c117c639717c4))
* **deps:** bump googleapis/release-please-action from 5.0.0 to 5.0.1 ([36d01c3](https://github.com/zenithfoundry/slm-gate/commit/36d01c369ef92ba81d76bf37514ccbbfb866edb7))
* **deps:** bump the minor-and-patch group across 1 directory with 3 updates ([70ac815](https://github.com/zenithfoundry/slm-gate/commit/70ac815968bff43e749fa0974b484ba1f4730531))
* **deps:** bump the minor-and-patch group across 1 directory with 3 updates ([85ca3be](https://github.com/zenithfoundry/slm-gate/commit/85ca3bef84827acca10eabb41122f02168f38356))
* **deps:** remove unused Langfuse and OpenTelemetry packages ([6da56ba](https://github.com/zenithfoundry/slm-gate/commit/6da56ba28e0f509553fb630160d3eb461e3c6d93))
* **llm-gate:** send the 413 after a refused upload ends ([f86e5e7](https://github.com/zenithfoundry/slm-gate/commit/f86e5e75c8f331f76b6ffec3896e3206a5bc29fb))
* remove unused Langfuse/OpenTelemetry packages and make the 413 reach the client ([dfd89ec](https://github.com/zenithfoundry/slm-gate/commit/dfd89ec2b5d2b317e9b334b5fdeff2db091cefc8))
* **tests:** standardize afterEach cleanup syntax across test files ([9343aaf](https://github.com/zenithfoundry/slm-gate/commit/9343aaf118208d9b6b7c46504b2827d84a1f3f31))

## [1.7.0](https://github.com/zenithfoundry/slm-gate/compare/v1.6.0...v1.7.0) (2026-12-08)


### Features

* **data:** update event statistics and fidelity metrics for December 2026 ([5463d2b](https://github.com/zenithfoundry/slm-gate/commit/5463d2ba33385d6dd09168e2cc794dd53c051f63))


### Bug Fixes

* **cache:** prevent replay of local-model failure notes in cache ([3151d3a](https://github.com/zenithfoundry/slm-gate/commit/3151d3a21d010abdc8d1c9c5c9b57a0d89e86dbe))
* **deps:** bump @hono/node-server from 2.1.1 to 2.1.11 ([ba0b218](https://github.com/zenithfoundry/slm-gate/commit/ba0b218700eeb867ddc349efe3f5861ef6f0a40f))
* **deps:** bump @hono/node-server from 2.1.1 to 2.1.11 ([097daa7](https://github.com/zenithfoundry/slm-gate/commit/097daa7184e172b30ad910f02293a40da339a6d7))
* **deps:** bump actions/create-github-app-token from 3.3.0 to 3.4.0 ([0d71d15](https://github.com/zenithfoundry/slm-gate/commit/0d71d153ddb913f5920af3e2c3f900a2452fa4f9))
* **deps:** bump body-parser from 2.3.0 to 2.4.0 ([bb7fd0a](https://github.com/zenithfoundry/slm-gate/commit/bb7fd0a96c49be5ceee6f95db145e5bd1e5d3dee))
* **deps:** bump cross-spawn from 7.0.6 to 7.1.2 ([5e955a7](https://github.com/zenithfoundry/slm-gate/commit/5e955a7846bed696c6c1792502fbcbdcbbfcdd17))
* **deps:** bump fast-uri from 3.1.8 to 3.1.9 ([cbd0a1d](https://github.com/zenithfoundry/slm-gate/commit/cbd0a1daa6d67fa95f396d961c3095012654a7d0))
* **deps:** bump github/codeql-action/analyze from 4.38.2 to 4.39.5 ([3a39618](https://github.com/zenithfoundry/slm-gate/commit/3a39618f7e3bbc7651660a3b61e6101da5e3bd5e))
* **deps:** bump github/codeql-action/init from 4.38.2 to 4.39.5 ([ffda2fe](https://github.com/zenithfoundry/slm-gate/commit/ffda2fed7668615776928f10fabcfa34e4f04006))
* **deps:** bump github/codeql-action/upload-sarif from 4.39.1 to 4.39.5 ([8d78cbc](https://github.com/zenithfoundry/slm-gate/commit/8d78cbc8ffa79ed6107a45da90a335f10226e2cf))
* **deps:** bump hono from 4.13.13 to 4.13.22 ([22a4a1a](https://github.com/zenithfoundry/slm-gate/commit/22a4a1a6936061cfcc3622ce2c49ad1e3f7c89a6))
* **deps:** bump pnpm/action-setup from 6.1.0 to 6.1.1 ([de72095](https://github.com/zenithfoundry/slm-gate/commit/de720955c9849d69b23fd516e277644446485f92))
* **deps:** bump qs from 6.16.0 to 6.17.1 ([e93e577](https://github.com/zenithfoundry/slm-gate/commit/e93e577a65f57388a89368c6d3adde2ab6b0164e))
* **deps:** bump qs from 6.16.0 to 6.17.1 ([42384d9](https://github.com/zenithfoundry/slm-gate/commit/42384d9a3c8bcfbf5fef6e2ca7562db49599c30f))
* **deps:** bump tar from 7.5.22 to 7.5.24 ([54d5dc9](https://github.com/zenithfoundry/slm-gate/commit/54d5dc963b4d7937cfe0f94b0b907ef556ddafaa))
* **deps:** bump the minor-and-patch group across 1 directory with 6 updates ([66cd591](https://github.com/zenithfoundry/slm-gate/commit/66cd591a9494038bf2252921d14d77925e99484e))
* **deps:** bump the minor-and-patch group across 1 directory with 6 updates ([458c3ca](https://github.com/zenithfoundry/slm-gate/commit/458c3ca7934d6c4daa5302ef43551dc19296d22a))
* **mcp-gate:** never cache local-model failure notes ([3682942](https://github.com/zenithfoundry/slm-gate/commit/36829429628c05f2ba794fe22dea17234d4921b3))
* **tests:** ensure stderr mock is cleared correctly after each test ([aab4331](https://github.com/zenithfoundry/slm-gate/commit/aab4331f5c21f74932d8ed8c0b45a7a90193431f))

## [1.6.0](https://github.com/zenithfoundry/slm-gate/compare/v1.5.1...v1.6.0) (2026-12-03)


### Features

* add SLM_PIN_COEXIST for coexisting models and improve model pinning logic ([b4c467a](https://github.com/zenithfoundry/slm-gate/commit/b4c467abe568ce252cbbbfa238d9919fc0d0ca94))
* **llm-gate:** add start, stop, and restart commands for gate management ([ec5b084](https://github.com/zenithfoundry/slm-gate/commit/ec5b084b6692f7bf2756b7aee9bb7aa3a905d313))
* **llm-gate:** route by x-llm-upstream, with optional gate-held keys for keyless local programs ([723d803](https://github.com/zenithfoundry/slm-gate/commit/723d8035afa1505fbfdb258c87aa3fcb61a9857f))
* **llm-gate:** route by x-llm-upstream, with optional gate-held keys for keyless local programs ([3f0d613](https://github.com/zenithfoundry/slm-gate/commit/3f0d613b585e806d6bd52237cde1922395bf70cf))


### Bug Fixes

* **data:** update event statistics and timestamps for improved accuracy ([414bf51](https://github.com/zenithfoundry/slm-gate/commit/414bf51b4aee6882a08823c40a1508a8e5c917a9))
* **llm-gate:** build each upstream address with URL setters, so a request can never change its host ([53c5c49](https://github.com/zenithfoundry/slm-gate/commit/53c5c497cef3ac818a6388c7153609e205822bf3))
* **mcp-gate:** start a downstream toolbox with none of slm-gate's settings ([3f0d613](https://github.com/zenithfoundry/slm-gate/commit/3f0d613b585e806d6bd52237cde1922395bf70cf))

## [1.5.1](https://github.com/zenithfoundry/slm-gate/compare/v1.5.0...v1.5.1) (2026-11-26)


### Bug Fixes

* **hardware:** update RAM presets for 128 GB models ([426e766](https://github.com/zenithfoundry/slm-gate/commit/426e766addb6886df7b383a90bf091043e9dd506))
* **pnpm-workspace:** update allowBuilds to use boolean values ([158143d](https://github.com/zenithfoundry/slm-gate/commit/158143dfdcd7eb2d55e2047b7611ee2d46be5014))
* **setup:** name the project and env settings when a missing model is set outside .env ([398bdb0](https://github.com/zenithfoundry/slm-gate/commit/398bdb02171f132a8a971220677f07c464f61fe9))
* **setup:** name the project and env settings when a missing model is set outside .env ([154331a](https://github.com/zenithfoundry/slm-gate/commit/154331af99c61e24065c731b8cbb30ba040db906))

## [1.5.0](https://github.com/zenithfoundry/slm-gate/compare/v1.4.0...v1.5.0) (2026-10-30)


### Features

* **cli:** metrics ships in the package; ledger:reset needs --yes; drop dead scripts; add archify dev dependency ([d4b82b9](https://github.com/zenithfoundry/slm-gate/commit/d4b82b990818561909e2015edc68a1c698622208))
* **config:** init profiles replace the 21 presets; plans supply window budgets ([117ef99](https://github.com/zenithfoundry/slm-gate/commit/117ef990ea0404c27c7a96d02b5a76fb9678c48b))
* **config:** init profiles replace the 21 presets; plans supply window budgets ([492c3bd](https://github.com/zenithfoundry/slm-gate/commit/492c3bd27c127625fff57c6d4325ee733199a706))
* **dashboard:** enhance ledger handling and error reporting for model gate integration ([8962b53](https://github.com/zenithfoundry/slm-gate/commit/8962b5337da65b95f6b8903f58bc351bf5f5bcab))


### Bug Fixes

* **deps:** bump @grpc/grpc-js from 1.14.4 to 1.14.6 ([714c0c5](https://github.com/zenithfoundry/slm-gate/commit/714c0c55becf757f9e0812bb91ef6dfd4a333689))
* **deps:** bump @grpc/grpc-js from 1.14.4 to 1.14.6 ([da20b86](https://github.com/zenithfoundry/slm-gate/commit/da20b8631217c32d746205c55c791c069288e919))
* **deps:** bump actions/configure-pages from 5.0.0 to 6.0.0 ([e3f0284](https://github.com/zenithfoundry/slm-gate/commit/e3f0284ef59778d29a28c9c44fc40742458e3189))
* **deps:** bump actions/setup-node from 7.0.0 to 7.1.0 ([3f0ec41](https://github.com/zenithfoundry/slm-gate/commit/3f0ec41fb273305adb4cfcb920a56480341a8bb7))
* **deps:** bump brace-expansion from 1.1.18 to 1.1.21 ([0b8c09e](https://github.com/zenithfoundry/slm-gate/commit/0b8c09eee18de4c457181a67065773840d7cd0c8))
* **deps:** bump hono from 4.13.9 to 4.13.13 ([a3f95ee](https://github.com/zenithfoundry/slm-gate/commit/a3f95ee0c6c0f973314107d2c114a121a11bf3ce))
* **deps:** bump ip-address from 10.5.0 to 10.7.4 ([09c9722](https://github.com/zenithfoundry/slm-gate/commit/09c97223e049ea3546b77bd2027c4f2023f797c2))
* **deps:** bump ip-address from 10.5.0 to 10.7.4 ([7f57b5a](https://github.com/zenithfoundry/slm-gate/commit/7f57b5aeac83ef3f3a625f710e084d7518ac14c0))
* **deps:** bump ossf/scorecard-action from 2.4.4 to 2.5.0 ([0e5c6e4](https://github.com/zenithfoundry/slm-gate/commit/0e5c6e45cde658ebbacb2ff70f52a90a02d59bf4))
* **deps:** bump proxy-addr from 2.0.7 to 2.0.8 ([42b0de1](https://github.com/zenithfoundry/slm-gate/commit/42b0de19a1a55849e2483643a55aa1633396965c))
* **deps:** bump the minor-and-patch group across 1 directory with 7 updates ([a38d591](https://github.com/zenithfoundry/slm-gate/commit/a38d59199f175051005feb1679dd1a2574737d95))
* **deps:** bump the minor-and-patch group across 1 directory with 7 updates ([8d3fa6b](https://github.com/zenithfoundry/slm-gate/commit/8d3fa6bbc97f622db4a4eb9595a7f8faaeacdcda))
* **deps:** bump undici from 8.10.0 to 8.11.2 ([a911669](https://github.com/zenithfoundry/slm-gate/commit/a911669eb9413f27aaf586a5c74df1f5d8111078))
* **deps:** bump undici from 8.11.2 to 8.12.3 ([#66](https://github.com/zenithfoundry/slm-gate/issues/66)) ([565b9ce](https://github.com/zenithfoundry/slm-gate/commit/565b9ced4637ba1c24e4da0548c036fd03cbdad1))
* **gates:** bug batch, timeouts on every outbound call, zod at the boundaries, one logger, graceful shutdown ([c8036c9](https://github.com/zenithfoundry/slm-gate/commit/c8036c94bbb0ce932baf2db746de5000d95c29c9))

## [1.4.0](https://github.com/zenithfoundry/slm-gate/compare/v1.3.0...v1.4.0) (2026-10-23)


### Features

* add backup file patterns to .gitignore to prevent accidental commits ([643e15f](https://github.com/zenithfoundry/slm-gate/commit/643e15ff8aa894d8dc7ea23b06137d37b9a9176e))
* enhance hedging lexicon and add tests for no-context replies ([8d4c53d](https://github.com/zenithfoundry/slm-gate/commit/8d4c53d6c9c6115896ae2b16ba6311cec33e42c0))
* enhance output logging and add 'unchanged' state to fidelity checks ([ebb32cf](https://github.com/zenithfoundry/slm-gate/commit/ebb32cf5aedb6e0b0ea3197774b86455a61f319e))
* **export:** handle absence of ledger by exporting zeros or computed data ([3c58ba2](https://github.com/zenithfoundry/slm-gate/commit/3c58ba224a623c5d3513e2d6eaa73aef378e2108))
* **gate:** remove first-message local answering (Step A) and the router bench ([4a3a9e6](https://github.com/zenithfoundry/slm-gate/commit/4a3a9e6398f2a5e74fd0aee5c37f5d4a34e7400d))
* local models do more — fidelity guard with learned protections, decision memory, repository index, ask_elision, per-turn routing data, model pinning ([8e4ed9e](https://github.com/zenithfoundry/slm-gate/commit/8e4ed9ee615802f733e2eb368e5eddc5d267eff1))
* local models do more — fidelity guard, decision memory, repo index, model pinning ([5d55ba2](https://github.com/zenithfoundry/slm-gate/commit/5d55ba22fd8f36a7e08f39e40029af5fba442706))
* **memory:** rolling conversation memory for the local steps ([7a905d1](https://github.com/zenithfoundry/slm-gate/commit/7a905d1b93c9817d5c19ea9300838a734f8227d9))
* **models:** update purposes for local models to clarify functionality ([0f9be31](https://github.com/zenithfoundry/slm-gate/commit/0f9be3106550d40b26dab62443934f42a7b09cdc))
* **resolver:** integrate decision memory and repo index evidence for enhanced resolution ([4b09089](https://github.com/zenithfoundry/slm-gate/commit/4b090896df087ec8f0a7864fb1a878f7095fce85))
* update local model configurations and introduce model pinning ([f289522](https://github.com/zenithfoundry/slm-gate/commit/f289522507ee56066a04590781dbeae49a5d5843))

## [1.3.0](https://github.com/zenithfoundry/slm-gate/compare/v1.2.2...v1.3.0) (2026-09-27)


### Features

* **setup:** AI setup prompt, slm-gate --version, and switching from a git checkout ([429c362](https://github.com/zenithfoundry/slm-gate/commit/429c3625e19a888342bc9a2cad610d5eac71a6ae))
* **setup:** connect-first tool pages, init points to the AI setup prompt, npm badges; fix setup errors in tool docs ([1095495](https://github.com/zenithfoundry/slm-gate/commit/1095495bf3d05c28a5cf33f5fbddaaff74b53e44))


### Bug Fixes

* **doctor:** skip the file check for a toolbox started by a command such as npx ([e9b548e](https://github.com/zenithfoundry/slm-gate/commit/e9b548ed9f07f48c7286283b3b9405e53c217cae))

## [1.2.2](https://github.com/zenithfoundry/slm-gate/compare/v1.2.1...v1.2.2) (2026-09-26)


### Bug Fixes

* **deps:** bump actions/setup-node from 4.4.0 to 7.0.0 ([2d473b9](https://github.com/zenithfoundry/slm-gate/commit/2d473b9266cd6e49184960ed1a39fbf9f3137cee))
* **deps:** bump actions/setup-node from 4.4.0 to 7.0.0 ([d54083a](https://github.com/zenithfoundry/slm-gate/commit/d54083a0b0360417f80d063f4a8990cf9f9eb578))
* **deps:** bump actions/upload-pages-artifact from 3.0.1 to 5.0.0 ([e891e1b](https://github.com/zenithfoundry/slm-gate/commit/e891e1b18fea748acc470121d68ce9a916dbdf26))
* **deps:** bump actions/upload-pages-artifact from 3.0.1 to 5.0.0 ([cec57e1](https://github.com/zenithfoundry/slm-gate/commit/cec57e18ed496cfe8a13822a72eb3e539b279d8c))
* **deps:** bump dotenv from 16.6.1 to 18.0.3 ([9217084](https://github.com/zenithfoundry/slm-gate/commit/92170849dcf09573fa17ed85da879bf8b1143f27))
* **deps:** bump pnpm/action-setup from 3.0.0 to 6.1.0 ([ecd63c5](https://github.com/zenithfoundry/slm-gate/commit/ecd63c5611a92d8ff5a0c67c2ff4ec74cb6cb1bf))
* **deps:** bump pnpm/action-setup from 3.0.0 to 6.1.0 ([1e8d7d3](https://github.com/zenithfoundry/slm-gate/commit/1e8d7d3dd8af654ea204f14ac89edd81fe3fe35f))

## [1.2.1](https://github.com/zenithfoundry/slm-gate/compare/v1.2.0...v1.2.1) (2026-09-26)


### Bug Fixes

* **deps:** bump the minor-and-patch group across 1 directory with 9 updates ([8e3ff27](https://github.com/zenithfoundry/slm-gate/commit/8e3ff27a5de16206a1cbbf797cf28dd477add478))
* **deps:** bump the minor-and-patch group across 1 directory with 9 updates ([df0e0fa](https://github.com/zenithfoundry/slm-gate/commit/df0e0fa334e3d12c4337ab22ef21136e5ef2f3b8))

## [1.2.0](https://github.com/zenithfoundry/slm-gate/compare/v1.1.0...v1.2.0) (2026-09-26)


### Features

* **cli:** add init and mcp commands for npm installs; accept the 64 and 128 GB RAM presets ([f85f958](https://github.com/zenithfoundry/slm-gate/commit/f85f958b8dab84835fa44a7e47e8e2bb98a9b4e1))
* **config:** RAM presets from 16 to 128 GB (new 48 GB), custom above 128 GB; drop under-16 GB; align docs, point to llmfit ([aceed2a](https://github.com/zenithfoundry/slm-gate/commit/aceed2a1e45133a4d056defd9a12fb3b0cf3ef27))

## [1.1.0](https://github.com/zenithfoundry/slm-gate/compare/v1.0.0...v1.1.0) (2026-09-26)


### Features

* **config:** keep settings and data in ~/.slm-gate for npm installs; give real-gate tests their own ports ([236f8f5](https://github.com/zenithfoundry/slm-gate/commit/236f8f57f5e76b4d17f03730feac6ce3df41b7f3))
* **config:** keep settings and data in ~/.slm-gate for npm installs; give real-gate tests their own ports ([32c0465](https://github.com/zenithfoundry/slm-gate/commit/32c04659f90ce7fff07277a6e17c87b147bc0824))

## 1.0.0 (2026-09-26)


### Features

* add agent column to events table and update cycle rate calculation to use provider-specific token metrics ([a117e5a](https://github.com/zenithfoundry/slm-gate/commit/a117e5a213e0d50d5f88ecd89195788de840dd5f))
* add cycle window extension metrics to report, sync, and dashboard configuration ([6f5d3b6](https://github.com/zenithfoundry/slm-gate/commit/6f5d3b64cdd40f38020a07c38546c43abb52d8e0))
* add cycle_minutes_saved metrics for ChatGPT, Claude, and Gemini to sync configuration ([ae5756e](https://github.com/zenithfoundry/slm-gate/commit/ae5756edc9c650fdb2f19390877ac33996e4f6bf))
* add desktop notifications for slm-gate issues and implement startup checks ([c936a93](https://github.com/zenithfoundry/slm-gate/commit/c936a937df624615ddae2c5ba5a734f88aeef8fe))
* add Google Gemini support and improve dynamic API URL path construction ([70d3b3d](https://github.com/zenithfoundry/slm-gate/commit/70d3b3d9f21137d973d05373555d65cbd0b1bc95))
* add Langfuse synchronization and local ledger reset utilities to CLI ([74d4c4b](https://github.com/zenithfoundry/slm-gate/commit/74d4c4bcfb5f58f52f07fa4630632c5a185c7d65))
* add OLLAMA_KEEP_ALIVE configuration to control model memory duration ([c9b2afe](https://github.com/zenithfoundry/slm-gate/commit/c9b2afe20a9e8c09ba39090df0df30f6d90537eb))
* add prompt caching support to Anthropic system, tool, and message formats ([a143e50](https://github.com/zenithfoundry/slm-gate/commit/a143e5006a25b77666811b6817cd9d138efa05e1))
* add PROVIDER configuration and improve ledger sync logging, error handling, and provider attribution logic. ([0f34436](https://github.com/zenithfoundry/slm-gate/commit/0f3443616f775501fe545384f1cb214cdc3eb30c))
* add provider tracking to ledger events with schema migration and utility functions for analytics ([de740ac](https://github.com/zenithfoundry/slm-gate/commit/de740ac5be368537dfd27e77cc7c903e670c178d))
* add RAM-preset configuration templates and expand documentation for LLM-gate deployment. add cli and docs ([8b7ad06](https://github.com/zenithfoundry/slm-gate/commit/8b7ad067b841638dfb9359d5aef138f1255e2450))
* add reporting and verification for local ledger against Langfuse ([e8c4ccc](https://github.com/zenithfoundry/slm-gate/commit/e8c4ccc659f68c9c16807bed8d12eb51c9ef94e8))
* add SLM_GATE_TESTING_MODEL config to support specialized benchmarking models ([ced6b05](https://github.com/zenithfoundry/slm-gate/commit/ced6b0527046fea5f9b48356759243dcd3213669))
* add spike passthrough proxy and llm-gate forwarding logic ([61ced9f](https://github.com/zenithfoundry/slm-gate/commit/61ced9f3ba5185455d91798ae63d92bfeec1ad36))
* add test:summary script to package.json for concise test output fix tests ([0a934d6](https://github.com/zenithfoundry/slm-gate/commit/0a934d61293af3953bc71fac0838b87d8e76a22f))
* add TLS downstream E2E test and refactor Langfuse integration to use direct SDK client ([6bb566f](https://github.com/zenithfoundry/slm-gate/commit/6bb566f7b3eeb0c678c0fbbffe46ac649b0f3e6d))
* add transient problem handling to startup checks and model gate notifications ([6b5c46b](https://github.com/zenithfoundry/slm-gate/commit/6b5c46b57979a48c1cc40dc132ff1564c6063326))
* **dashboard:** add static site export and local server for metrics dashboard ([c6cab0b](https://github.com/zenithfoundry/slm-gate/commit/c6cab0bb74c7feec328b3ce2340b7746d943091e))
* **dashboard:** enhance widget placement logic and add verification for persisted placements ([cc9e4dd](https://github.com/zenithfoundry/slm-gate/commit/cc9e4ddd301247feb4a04acf3f5b3b3785714468))
* **dashboard:** update README and add dashboard publish script ([df6a176](https://github.com/zenithfoundry/slm-gate/commit/df6a176bbc3f84d2f394088ff4264f0a27e78435))
* **docs:** enhance README with detailed visual explanations and diagrams ([4428427](https://github.com/zenithfoundry/slm-gate/commit/44284271775cdb344aacc8b21d5c45ad05c0a265))
* **docs:** update README to clarify MCP and model gate functionalities ([5bad707](https://github.com/zenithfoundry/slm-gate/commit/5bad707b1ed941468ffca4a2c486ac84f7de4822))
* **doctor:** apple-silicon-aware hardware checks + fallback config ([b58489f](https://github.com/zenithfoundry/slm-gate/commit/b58489f8cb2d0ca402fd9975379dbc115ebd27f5))
* enforce local-only access for slm-gate and mcp-gate servers ([998dee7](https://github.com/zenithfoundry/slm-gate/commit/998dee77085c206800cc5e77866e89dc3629e7fa))
* enforce Native Structured Outputs across all model interactions to improve stability and reliability ([005e4ab](https://github.com/zenithfoundry/slm-gate/commit/005e4ab501d9bcb0a0d3dd1692bd770589106b21))
* enhance CI workflow with better-sqlite3 verification and update package engines ([61ab38b](https://github.com/zenithfoundry/slm-gate/commit/61ab38b00c97e3c49ccca518de15fe39b09e553d))
* enhance Ollama probing with detailed error handling and testing scenarios ([353bf5e](https://github.com/zenithfoundry/slm-gate/commit/353bf5ed10366351555721a6b005f4002347e9c1))
* enhance telemetry transport with environment tagging and implement shared exponential backoff for retries ([6efdae8](https://github.com/zenithfoundry/slm-gate/commit/6efdae879b676d28dd5bbdc0abc3159c4c4b51b0))
* enhance toolbox result handling to preserve all content while conditioning only text ([07d9f5a](https://github.com/zenithfoundry/slm-gate/commit/07d9f5a5d78e93e09a77fe82d5650fd084d13c02))
* implement adaptive distillation feedback loop with semantic embedding support and user-configurable preservation patterns ([b5cd027](https://github.com/zenithfoundry/slm-gate/commit/b5cd02710279bed1080534ee973e92ee57534b1e))
* implement ambiguity resolution pipeline with decision extraction, evidence-based reasoning, and risk-aware gating ([7ccde4c](https://github.com/zenithfoundry/slm-gate/commit/7ccde4c7de3c1bc00f582c85d18908e37f948b60))
* implement dynamic ledger path creation for E2E tests and improve environment variable handling ([61ab38b](https://github.com/zenithfoundry/slm-gate/commit/61ab38b00c97e3c49ccca518de15fe39b09e553d))
* implement exponential backoff with jitter for network/rate-limit errors and update classification prompt and test harness logging ([c72ad01](https://github.com/zenithfoundry/slm-gate/commit/c72ad01f447afdbce600b16c75298d37272f9df6))
* implement MCP gateway server with proxy capabilities and prompt conditioning pipeline ([1c8f74b](https://github.com/zenithfoundry/slm-gate/commit/1c8f74b664cc5d83645809ce68c98d48824f4109))
* implement monotonic SLM response verification logic and add unit tests ([8f3678f](https://github.com/zenithfoundry/slm-gate/commit/8f3678f3463a394c1dd0084e2a2072174060dea7))
* implement native LLM gateway server with request routing, multi-format proxying, and SLM integration. ([52cea7e](https://github.com/zenithfoundry/slm-gate/commit/52cea7e49b4aaaead64d82d130ad151ea0abb1d4))
* implement persistent Langfuse queue with sync utility and telemetry metrics support ([7bc4c49](https://github.com/zenithfoundry/slm-gate/commit/7bc4c497106182d460d5d47f36bb0ed1360402d8))
* implement semantic caching for LLM responses using vector embeddings and file context verification ([25e62a1](https://github.com/zenithfoundry/slm-gate/commit/25e62a1657bc5f23a08e0cc86c7df6bbd620e39e))
* implement SLM integration with Ollama/OpenAI support, self-consistency reasoning, and classification utilities. ([64c7720](https://github.com/zenithfoundry/slm-gate/commit/64c7720db2dbf032dfddad4483cb6fec1fe599a3))
* implement sqlite-based event ledger with langfuse mirroring and cost calculation logic ([ffe2186](https://github.com/zenithfoundry/slm-gate/commit/ffe2186deef94965880dc1e5fb9796407ccc837a))
* implement stranded server detection and cleanup for MCP servers ([7505c0f](https://github.com/zenithfoundry/slm-gate/commit/7505c0fde5c4a4607d0d398475f11abdeb2c6c6f))
* implement subscription-based plan management for token rate limiting and update configuration examples. ([bab2d4b](https://github.com/zenithfoundry/slm-gate/commit/bab2d4ba7d5d4b08be22e11367f9e6f912ba6f16))
* implement text distillation module with configurable pattern preservation for model optimization ([4cb170d](https://github.com/zenithfoundry/slm-gate/commit/4cb170dd63d78a09fb9244d91265cde4329a8ea0))
* implement TLS analytics mapping and downstream configuration in tech-lead-stack adapter ([d2293dc](https://github.com/zenithfoundry/slm-gate/commit/d2293dc9906bdccdc7b138111cf60f7e03e7b4ad))
* initialize project structure with core gate middleware, configuration management, and architecture documentation ([093d1c1](https://github.com/zenithfoundry/slm-gate/commit/093d1c1c79acb834c5eab5e000b6347381bc4fdb))
* introduce E2E test suite for ambiguity resolution and standalone MCP, and add logging to SLM client initialization and request pipelines. ([de0b762](https://github.com/zenithfoundry/slm-gate/commit/de0b7628a770ca569efeb4552b22eee21fe31f71))
* introduce preservation patterns for SLM contextual compression ([fdb584a](https://github.com/zenithfoundry/slm-gate/commit/fdb584a7d4d56c7fa0c41305e2e570148f67bc5f))
* **llm-gate:** implement local-first request handling and response logging ([ea05b74](https://github.com/zenithfoundry/slm-gate/commit/ea05b741fbdd09bd5db1e3f1563014a535ba0a9b))
* **pricing:** update model pricing and introduce provider registry ([7251b92](https://github.com/zenithfoundry/slm-gate/commit/7251b925303749802d7b0d45ea5feb52bfbaba54))
* support Anthropic-style API authentication and URL formatting in doctor check ([a474cda](https://github.com/zenithfoundry/slm-gate/commit/a474cda6a39da3a9384f3edc07b18ce01350d1ae))
* **tests:** reorganize imports and enhance cycle metrics tests with additional utility functions ([98d8927](https://github.com/zenithfoundry/slm-gate/commit/98d8927d4f32dd460d8455695ac88a38c622858a))
* update preserve token format to brackets and add robust fallback restoration logic ([62611fb](https://github.com/zenithfoundry/slm-gate/commit/62611fbd1be02d57ac2d691d4d81a0771aab662c))


### Bug Fixes

* ensure ledger directory exists and explicitly handle nulls for optional sqlite parameters ([df9b746](https://github.com/zenithfoundry/slm-gate/commit/df9b74676908a33e4ff6026de57a1d649ed92f45))
* ensure narrative runs are processed through a bounded pool in distillation ([61ab38b](https://github.com/zenithfoundry/slm-gate/commit/61ab38b00c97e3c49ccca518de15fe39b09e553d))
* installation, ledger path and conditioning-quality fixes, with Node 22 floor and dependency updates ([27bdfb0](https://github.com/zenithfoundry/slm-gate/commit/27bdfb00addd159743915e485e15f5ccef1a9a72))
* **security:** restrict spike proxy to gate routes and this computer ([b773fcd](https://github.com/zenithfoundry/slm-gate/commit/b773fcd98e7212ee85a8d4b6027e453bf8b8bc21))
* treat all pipeline errors as soft failures and update E2E assertions to handle resolver timeouts ([554ace5](https://github.com/zenithfoundry/slm-gate/commit/554ace5e1cd1fc328d6ba0abdb893b88e6588ce6))
