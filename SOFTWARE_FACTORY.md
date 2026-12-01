# Software Factory — Hướng dẫn sử dụng

Software factory trong repo này là một dây chuyền tự động biến **PRD → GitHub Issues → code đã test, đã review → merge / pull request → changelog**. Mỗi công đoạn do một agent Claude Code đảm nhiệm, chạy trong Docker sandbox cách ly, điều phối bởi [Sandcastle](https://github.com/mattpocock/sandcastle). Phần "máy móc" quyết định chất lượng (quality gate, giới hạn vòng lặp, báo cáo) là code TypeScript thuần, không phụ thuộc vào việc agent có "nhớ" chạy test hay không.

```
            ┌───────────┐
  PRD.md ──►│  INTAKE   │──► GitHub Issues (label: Sandcastle, có "Depends on")
            └───────────┘
                  │
   ┌──────────────▼──────────────────────────────────────────────────────┐
   │  mỗi ROUND                                                           │
   │  ┌─────────┐   ┌───────────────────────────────────────┐             │
   │  │  PLAN   │──►│  BUILD (song song, mỗi issue 1 sandbox)│            │
   │  │ dep graph│  │  implement → gate → (fix → gate)*      │             │
   │  └─────────┘   │            → review → gate             │             │
   │                └───────────────┬───────────────────────┘             │
   │                                ▼                                     │
   │          mode=local: MERGE vào branch hiện tại ──► RELEASE (tuỳ chọn)│
   │          mode=pr:    push + mở Pull Request cho người duyệt          │
   └──────────────────────────────────────────────────────────────────────┘
                  │
            .sandcastle/reports/run-*.md  (tokens, thời gian, kết quả từng issue)
```

---

## 1. Thành phần

| Thành phần | Vai trò |
| --- | --- |
| `.sandcastle/main.mts` | CLI: `run`, `doctor`, `intake`, `plan`, `build`, `release` |
| `.sandcastle/factory.config.mts` | Toàn bộ cấu hình (model, giới hạn, gate, chế độ merge) + biến môi trường `FACTORY_*` |
| `.sandcastle/factory/pipeline.mts` | Vòng lặp doctor → plan → build → merge → release |
| `.sandcastle/factory/stages/*.mts` | Một file cho mỗi công đoạn: `intake`, `plan`, `build`, `merge`, `release` |
| `.sandcastle/factory/doctor.mts` | Kiểm tra tiền điều kiện trước khi tốn token |
| `.sandcastle/factory/report.mts` | Gom token/thời gian/kết quả, xuất JSON + Markdown |
| `.sandcastle/prompts/*.md` | Bảy prompt tương ứng bảy vai trò agent |
| `.sandcastle/CODING_STANDARDS.md` | Chuẩn code mà reviewer áp dụng |
| `.sandcastle/Dockerfile` | Môi trường sandbox (Node 22, git, gh, Claude Code) |
| `.sandcastle/.env` | `CLAUDE_CODE_OAUTH_TOKEN` hoặc `ANTHROPIC_API_KEY`, `GH_TOKEN` (không commit) |

Bảy vai trò agent và model mặc định:

| Vai trò | Việc làm | Model mặc định |
| --- | --- | --- |
| intake | Tách PRD thành issue nhỏ, có acceptance criteria và "Depends on" | `claude-opus-5-5` |
| planner | Dựng đồ thị phụ thuộc, chọn issue không bị chặn để làm song song | `claude-opus-5-5` (effort high) |
| implementer | Cài đặt test-first, commit theo Conventional Commits | `claude-sonnet-5-5` |
| fixer | Sửa khi quality gate đỏ, chỉ được chạm vào root cause | `claude-sonnet-5-5` |
| reviewer | Review diff, tự sửa lỗi nhỏ hoặc reject, trả verdict JSON | **Codex** `gpt-6-astra` (effort high) |
| merger | Merge các branch xanh, giải quyết conflict, chạy gate, đóng issue | `claude-sonnet-5-5` |
| release | Cập nhật CHANGELOG, bump version, commit (không push/tag) | `claude-sonnet-5-5` |

---

## 2. Yêu cầu

- **Git repo có remote GitHub.** Sandcastle làm việc bằng branch + worktree, `gh` cần remote `origin` để biết repo nào.
- Docker Desktop đang chạy.
- Node.js >= 22, npm.
- Claude Code đã đăng nhập trên máy (để lấy token bằng `claude setup-token`), hoặc một Anthropic API key.
- **Codex CLI đã đăng nhập ChatGPT trên máy** (`codex login`), vì vai trò `reviewer` chạy trên Codex chứ không phải Claude. Factory tự copy `~/.codex/auth.json` sang `.sandcastle/codex-home/` mỗi lần khởi động, nên **không cần** `OPENAI_API_KEY`. Muốn reviewer quay về Claude: `FACTORY_PROVIDER_REVIEWER=claude`.
- GitHub fine-grained PAT: **Issues** read/write, **Metadata** read. Chế độ `pr` cần thêm **Contents** và **Pull requests** read/write.
- `gh` trên máy host là tuỳ chọn (sandbox có `gh` riêng), nhưng có thì `doctor` kiểm tra được label và lệnh `build --issue N` tự lấy tiêu đề.

---

## 3. Cài đặt lần đầu

```bash
# 1. Dependencies của orchestrator (đã có trong package.json)
npm install

# 2. Token
cp .sandcastle/.env.example .sandcastle/.env
#    điền CLAUDE_CODE_OAUTH_TOKEN (chạy `claude setup-token`) hoặc ANTHROPIC_API_KEY, và GH_TOKEN

# 3. Đăng nhập Codex bằng tài khoản ChatGPT (cho vai trò reviewer)
codex login
#    Kiểm tra: codex login status  ->  "Logged in using ChatGPT"

# 4. Build image sandbox (chạy lại mỗi khi sửa Dockerfile)
npm run factory:image

# 5. Label trên GitHub cho các issue factory được phép làm
gh label create Sandcastle --color 0E8A16 --description "Picked up by the software factory"

# 6. Kiểm tra toàn bộ tiền điều kiện
npm run factory:doctor
```

`doctor` phải không còn dòng `FAIL`. `WARN` là cảnh báo, không chặn chạy.

Dự án của bạn **phải** có ít nhất một trong các scripts `typecheck`, `lint`, `test` trong `package.json`. Gate mặc định gọi chúng với `--if-present`, nghĩa là script không tồn tại thì lệnh đó **exit 0 trong im lặng** — gate báo "passed" mà chẳng kiểm tra gì.

Vì vậy `doctor` có check **Quality gate**: nếu mọi gate đều là no-op, nó `FAIL` khi `merge-mode = local` (code chưa kiểm tra sẽ vào thẳng nhánh tích hợp) và chỉ `WARN` ở `pr` mode (còn người review PR). Thêm một script thật, hoặc đặt `FACTORY_GATES`, để qua check này.

---

## 4. Vận hành

### 4.1 Từ PRD ra backlog

Đặt PRD dưới dạng markdown **trong repo** (ví dụ `docs/prd/checkout.md`), rồi:

```bash
npm run factory:intake -- --prd docs/prd/checkout.md
```

Agent đọc PRD, xem backlog hiện có để tránh trùng, tạo tối đa `FACTORY_INTAKE_MAX_ISSUES` (mặc định 15) issue với label `Sandcastle`, mỗi issue có Context / Scope / Out of scope / Acceptance criteria / Depends on. Hãy đọc lướt các issue vừa tạo, chỉnh sửa hoặc xoá trước khi cho factory chạy.

Bạn cũng có thể tự viết issue bằng tay; chỉ cần gắn label và ghi `Depends on: #N` nếu có phụ thuộc.

### 4.2 Xem kế hoạch trước khi tốn tiền

```bash
npm run factory:plan
```

Chạy doctor + planner, in ra issue sẽ làm và issue đang bị chặn, không build gì.

### 4.3 Chạy dây chuyền

```bash
npm run factory                       # toàn bộ vòng lặp, dùng cấu hình mặc định
npm run factory -- --rounds 2 --max-parallel 3
npm run factory -- --merge-mode pr    # mở PR thay vì merge thẳng
npm run factory -- --no-review        # bỏ bước AI review (vẫn có gate)
npm run factory -- --release          # thêm bước changelog sau mỗi lần merge
npm run factory -- --verbose          # stream output agent ra terminal
```

Mỗi round: plan → build song song → merge → (release). Vòng lặp dừng khi hết issue không bị chặn, đạt `--rounds`, planner trả output hỏng, hoặc merge thất bại. Issue đã thử trong run này (thành công hay thất bại) sẽ không được chọn lại ở round sau.

`Ctrl+C` huỷ agent đang chạy; worktree có thay đổi chưa commit được giữ lại trên đĩa để bạn xem.

### 4.4 Một issue riêng lẻ

```bash
npm run factory:build -- --issue 42            # implement → gate → review, để lại branch factory/issue-42
npm run factory:build -- --issue 42 --merge    # ...rồi merge vào branch hiện tại
npm run factory:build -- --issue 42 --title "Add rate limiting"   # khi host không có gh
```

### 4.5 Chỉ chạy release

```bash
npm run factory:release
```

### 4.6 Gọi từ Claude Code (`/factory`)

Skill `.claude/skills/factory/SKILL.md` gom các lệnh trên vào một slash command. Skill chỉ chạy khi bạn tự gõ `/factory`; Claude không tự kích hoạt vì factory tốn token và có thể merge code.

| Lệnh | Tương đương |
| --- | --- |
| `/factory doctor` | `npm run factory:doctor` |
| `/factory image` | `npm run factory:image` |
| `/factory intake docs/prd/x.md` | `npm run factory:intake -- --prd docs/prd/x.md` |
| `/factory plan` | `npm run factory:plan` |
| `/factory build 42 [--merge] [--title "..."]` | `npm run factory:build -- --issue 42 ...` |
| `/factory run [cờ]` | `npm run factory -- --rounds 1 --max-parallel 1 --merge-mode pr [cờ]` |
| `/factory release` | `npm run factory:release` |
| `/factory report` | tóm tắt report mới nhất trong `.sandcastle/reports/` |

**`/factory auto`: tự động theo tính năng.** Mỗi tính năng là các issue mang chung label `f<N>-<slug>`, ví dụ `f2-bridge-core`. Lệnh này chọn tính năng có `N` nhỏ nhất còn issue mở, tạo nhánh `feature/<slug>` từ `main`, rồi chạy factory ở chế độ `local` trên nhánh đó. Issue nào lỗi được chạy lại một lần. Xong, nó push nhánh, mở PR lên `main` và dừng chờ bạn review. Khi còn PR `feature/*` chưa merge, `auto` không bắt đầu tính năng mới. Duyệt và merge PR xong thì gõ `/factory auto` để làm tính năng tiếp theo.

`run` mặc định chạy một round ở chế độ `pr` để bạn quan sát an toàn. Cờ bạn truyền vào luôn thắng mặc định (ví dụ `/factory run --rounds 10 --merge-mode local`). Nếu chọn `local` khi đang ở `main`/`master` hoặc working tree bẩn, skill dừng lại hỏi xác nhận trước. Các lệnh dài chạy nền; xong thì skill đọc report và tóm tắt.

### 4.7 Làm trọn một tính năng (`/feature`)

Skill `.claude/skills/feature/SKILL.md` nhận một yêu cầu tính năng (gõ `/feature <mô tả>`, hoặc chỉ cần bảo Claude "build tính năng ...") và tự chạy đến hết: viết brief kèm **walkthrough** (các bước người dùng làm trong app), intake, gắn label `f<N>-<slug>`, chạy factory trên `feature/<slug>`, tự xử lý issue lỗi, rồi mở app chạy lại walkthrough và sửa mọi chỗ còn thiếu. Nó chỉ dừng khi đã mở PR lên `main` và báo cáo cho bạn kiểm tra. Khác `/factory auto`: không cần bạn viết brief hay duyệt issue trước, không dừng khi còn PR `feature/*` khác đang mở, và các quyết định thiết kế do Claude tự chốt rồi liệt kê trong PR. `main` vẫn chỉ thay đổi khi bạn merge PR.

---

## 5. Vòng đời một issue

Mỗi issue được build trong **một sandbox duy nhất** (một container, một worktree, một branch `factory/issue-<N>`):

1. **implement** — tối đa `FACTORY_IMPLEMENT_ITERATIONS` lượt agent. Không commit → kết thúc với `no_changes`.
2. **gate** — orchestrator chạy từng lệnh trong `gates` bên trong sandbox. Lệnh đầu tiên lỗi thì dừng.
3. **fix** — nếu gate đỏ, fixer nhận tail output lỗi, sửa, rồi gate chạy lại. Lặp tối đa `FACTORY_FIX_ATTEMPTS` lần. Vẫn đỏ → `gate_failed`, factory để lại comment trên issue kèm log.
4. **review** — reviewer đọc diff + `CODING_STANDARDS.md`, trả về `<review>{verdict, summary, findings}</review>`:
   - `approved`: không đổi gì.
   - `fixed`: reviewer đã tự sửa và commit → gate chạy lại một lần nữa.
   - `rejected`: không merge, comment lý do lên issue → `rejected`.
5. **hand-off** — `local`: branch được đánh dấu `merge_ready` chờ merger; `pr`: push branch, mở PR (`Closes #N`) → `pr_opened`.

| Trạng thái | Nghĩa | Việc của bạn |
| --- | --- | --- |
| `merge_ready` | Xanh gate + review, sẽ được merger gom vào | Không |
| `pr_opened` | PR đã mở, link trong report | Review và merge PR |
| `no_changes` | Agent không commit (issue không rõ, bị chặn, hoặc đã xong) | Đọc comment trên issue |
| `gate_failed` | Hết lượt fix mà gate vẫn đỏ | Xem log, sửa tay hoặc chạy lại `build --issue` (branch giữ nguyên tiến độ) |
| `rejected` | Reviewer từ chối | Đọc summary trong comment, quyết định hướng khác |
| `error` | Lỗi hạ tầng (Docker, mạng, timeout) | Xem `note` trong report, chạy lại |

Branch tên cố định theo số issue, nên chạy lại cùng issue sẽ **tiếp tục** worktree cũ thay vì làm từ đầu (prompt implementer được nhắc kiểm tra commit đã có).

---

## 6. Hai chế độ merge

| | `local` (mặc định) | `pr` |
| --- | --- | --- |
| Sau khi build | Một agent merge tất cả branch xanh vào branch hiện tại, chạy gate, đóng issue | Push từng branch, mở PR, issue vẫn mở |
| Số round | Nhiều (issue đóng dần → mở khoá issue khác) | Luôn 1 (issue chưa đóng nên re-plan sẽ chọn lại) |
| Phù hợp | Repo cá nhân, nhánh tích hợp riêng (`factory/main`), tối đa tự động | Team có quy trình review, branch protection |
| Yêu cầu thêm | Working tree sạch; nên chạy trên nhánh tích hợp rồi tự mở PR lớn lên `main` | `origin` remote; token có quyền Contents + Pull requests |

Lời khuyên: với dự án thật, chạy `local` **trên một nhánh tích hợp** (ví dụ `git switch -c factory/sprint-12`) rồi mở PR nhánh đó lên `main` để người review một lần.

---

## 7. Cấu hình

Sửa trực tiếp `.sandcastle/factory.config.mts`, hoặc đặt biến môi trường (có thể để trong `.sandcastle/.env`). CLI flag thắng env, env thắng file.

| Biến | Mặc định | Ý nghĩa |
| --- | --- | --- |
| `FACTORY_LABEL` | `Sandcastle` | Label của issue factory được phép làm |
| `FACTORY_MODEL_INTAKE` / `_PLANNER` / `_IMPLEMENTER` / `_FIXER` / `_REVIEWER` / `_MERGER` / `_RELEASE` | xem bảng vai trò | Model cho từng vai trò |
| `FACTORY_PROVIDER_REVIEWER` | `codex` | Backend cho reviewer: `codex` hoặc `claude` |
| `FACTORY_REVIEW_FALLBACK_MODEL` | `claude-opus-5-5` | Khi review Codex lỗi (hết quota, auth, CLI exit ≠ 0), chạy lại review **một lần** bằng model Claude này trong cùng sandbox, không build lại. `off` để tắt |
| `FACTORY_CODEX_HOME` | `.sandcastle/codex-home` | Thư mục mount làm `~/.codex` của sandbox; tự seed từ `~/.codex/auth.json` |
| `FACTORY_ROUNDS` | 10 | Số vòng plan → build → merge |
| `FACTORY_ISSUES_PER_ROUND` | 4 | Số issue lấy từ planner mỗi vòng |
| `FACTORY_MAX_PARALLEL` | 2 | Số sandbox chạy đồng thời (mỗi cái là một container + copy `node_modules`) |
| `FACTORY_IMPLEMENT_ITERATIONS` | 50 | Lượt agent tối đa cho implementer |
| `FACTORY_FIX_ATTEMPTS` / `FACTORY_FIX_ITERATIONS` | 2 / 5 | Số lần fix sau gate đỏ, số lượt agent mỗi lần |
| `FACTORY_IDLE_TIMEOUT` | 600 | Giây không có output thì huỷ run |
| `FACTORY_GATES` | `npm run typecheck --if-present;;npm run lint --if-present;;npm test --if-present` + gate Python + gate C# | Lệnh gate, ngăn cách bằng `;;`. Gate Python (`uv sync --frozen`, `ruff`, `mypy`, `pytest` trong `apps/backend`) chỉ chạy khi có `apps/backend/pyproject.toml`; gate C# (`dotnet test agent/NanoBIM.Agent.sln`) chỉ chạy khi có file `.sln` đó. `npm test`, `pytest` và `dotnet test` được bọc `timeout -k 30s 20m` (quá 20 phút thì gate trượt với mã 124, không treo cả lần chạy). `doctor` chỉ đếm gate thực sự chạy |
| `FACTORY_REVIEW` | `true` | Bật/tắt AI review |
| `FACTORY_MERGE_MODE` | `local` | `local` hoặc `pr` |
| `FACTORY_RELEASE` / `FACTORY_RELEASE_BUMP` | `false` / `patch` | Bước release và kiểu bump (`none`, `patch`, `minor`) |
| `FACTORY_IMAGE` | `sandcastle:<tên thư mục>` | Tên image Docker |
| `FACTORY_SETUP` | `npm install` | Lệnh chạy trong sandbox mới, ngăn cách `;;` |
| `FACTORY_COPY_TO_WORKTREE` | `node_modules` (Windows: rỗng) | Thư mục host copy vào worktree để khỏi cài lại từ đầu. Đặt rỗng để tắt |
| `FACTORY_BRANCH_PREFIX` | `factory/issue-` | Tiền tố branch |
| `FACTORY_INTAKE_MAX_ISSUES` | 15 | Số issue tối đa intake tạo từ một PRD |

Ví dụ `.sandcastle/.env` cho dự án Python:

```
FACTORY_GATES=ruff check .;;mypy src;;pytest -q
FACTORY_SETUP=pip install -e .[dev]
FACTORY_COPY_TO_WORKTREE=.venv
```

(và thêm Python vào `Dockerfile`, rồi `npm run factory:image`).

---

## 8. Báo cáo, log, debug

- **Report**: `.sandcastle/reports/run-<timestamp>.md` và `.json` — bảng từng issue (trạng thái, số commit, token, thời gian, link PR hoặc lý do lỗi), danh sách issue bị chặn mỗi round, token của từng stage.
- **Log agent**: `.sandcastle/logs/` — mỗi lần chạy agent một file; đường dẫn in ra sau mỗi stage và nằm trong report.
- **Session Claude**: Sandcastle sao chép session JSONL về host, nên có thể `claude --resume <id>` để hỏi agent "tại sao làm thế".
- **Worktree**: `.sandcastle/worktrees/` — branch đang dở hoặc có thay đổi chưa commit; `git worktree list` để xem. Thư mục worktree mà git không còn theo dõi (Windows hay để sót sau khi đóng sandbox) được build tự xoá trước khi tạo sandbox mới và sau khi đóng; worktree được giữ vì có thay đổi chưa commit thì không bị đụng.
- `--verbose` stream toàn bộ output agent ra terminal thay vì file (tiện khi debug một issue).

---

## 9. Tuỳ biến

- **Prompt**: sửa file trong `.sandcastle/prompts/`. Placeholder `{{KEY}}` phải có trong `promptArgs` của stage tương ứng (xem `stages/*.mts`); `` !`lệnh` `` chạy trong sandbox và phải exit 0. Mọi prompt kết thúc bằng `<promise>COMPLETE</promise>`; planner/intake/reviewer còn phải trả block JSON (`<plan>`, `<intake>`, `<review>`).
- **Chuẩn code**: `.sandcastle/CODING_STANDARDS.md` được reviewer nạp mỗi lần review. Ngắn, cụ thể, đúng dự án.
- **Môi trường**: thêm runtime/tool vào `.sandcastle/Dockerfile`, giữ user `agent`, `git`, `gh`, Claude Code; rồi `npm run factory:image`.
- **Thêm công đoạn**: tạo `stages/<ten>.mts` theo mẫu `release.mts` (một `run()` + ghi `ctx.report.stage`), gọi từ `pipeline.mts`, thêm prompt và tên file vào `PROMPT_FILES` trong `doctor.mts`.
- **Kiểm tra code orchestrator** sau khi sửa: `npm run factory:typecheck`.

---

## 10. Chi phí và an toàn

- Chi phí chủ yếu ở implementer (nhiều lượt) và reviewer (Opus đọc toàn bộ diff). Giảm bằng `FACTORY_IMPLEMENT_ITERATIONS`, `--no-review` cho issue nhỏ, hoặc hạ model reviewer xuống Sonnet.
- Mỗi sandbox song song là một container đầy đủ; trên máy cá nhân `FACTORY_MAX_PARALLEL=2` là hợp lý.
- Agent chạy với quyền ghi vào worktree của branch riêng, không đụng branch hiện tại cho tới bước merge. Prompt cấm sửa `.sandcastle/`, cấm xoá/skip test, cấm force-push; gate là lớp chặn độc lập với prompt.
- Factory **không bao giờ** push lên `main`, không tag, không publish. `pr` mode chỉ push branch issue.
- Token nằm trong `.sandcastle/.env` (đã ignore). Không bao giờ đưa token vào prompt hay issue.

---

## 11. Xử lý sự cố

| Triệu chứng | Nguyên nhân thường gặp | Cách xử lý |
| --- | --- | --- |
| `doctor`: `not a git repository` | Thư mục chưa `git init` | Xem mục 2 |
| `doctor`: `Sandbox image ... missing` | Chưa build image hoặc đổi tên thư mục | `npm run factory:image` hoặc đặt `FACTORY_IMAGE` |
| `could not list labels` | Host không có `gh` hoặc chưa có remote | Thêm remote; cài `gh` hoặc tạo label trên web |
| Planner trả `invalid <plan>` | Model không tuân format | Đã có 1 lần retry tự động; nếu vẫn lỗi, đọc log và siết lại `plan-prompt.md` |
| Nhiều issue `no_changes` | Issue quá mơ hồ, hoặc tất cả bị chặn | Viết acceptance criteria rõ hơn, kiểm tra "Depends on" |
| Nhiều `gate_failed` | Gate đỏ ngay trên base branch | Chạy gate tay trên base branch trước; factory không sửa lỗi có sẵn |
| `doctor`: `Quality gate: every gate is a no-op` | `package.json` không có `typecheck`/`lint`/`test` | Thêm script thật, hoặc `FACTORY_GATES=...`, hoặc tạm dùng `--merge-mode pr` |
| Reviewer chết với `workspace routing discovery unauthorized (401)` | Token Codex trong `codex-home` đã hết hạn / bị rotate | Chạy lại lệnh factory (tự seed lại token). Vẫn lỗi thì `codex login` trên host |
| Reviewer báo `Model metadata for ... not found` | Model chưa có trong catalog của CLI trong image | Nâng `@openai/codex` trong `Dockerfile` rồi `npm run factory:image` |
| `AgentIdleTimeoutError` | Agent treo (hỏi xác nhận, chờ mạng) | Tăng `FACTORY_IDLE_TIMEOUT`; xem log file để biết dừng ở đâu |
| Merge thất bại | Conflict phức tạp hoặc gate đỏ sau merge | Kiểm tra branch hiện tại (`git status`), merge tay các branch còn lại |
| Worktree "đang dở" chặn chạy lại | Thay đổi chưa commit từ lần trước | `git -C .sandcastle/worktrees/<tên> status`, commit hoặc xoá worktree |
| Chạy trên Windows chậm khi tạo sandbox | Copy `node_modules` vào worktree | Đặt `FACTORY_COPY_TO_WORKTREE=` rỗng và để `npm install` trong sandbox dùng cache |
| `node_modules` trên host hỏng sau khi merge (`tsx is not recognized`) | Bản cũ để merger chạy `npm install` của Linux thẳng vào host | Đã sửa: merger, planner, intake và release dùng `.sandcastle/merger-node_modules`. Nếu vẫn gặp thì chạy `npm ci` |

---

## 12. Checklist trước lần chạy thật đầu tiên

- [ ] Repo có `origin`, nhánh hiện tại là nhánh tích hợp, working tree sạch.
- [ ] `npm run factory:doctor` không còn `FAIL`.
- [ ] `package.json` của dự án có `typecheck` / `lint` / `test` **thật** (doctor check `Quality gate` phải xanh) và chúng đang xanh trên nhánh hiện tại.
- [ ] `CODING_STANDARDS.md` đã thay bằng chuẩn thật của dự án.
- [ ] Có ít nhất 2 issue nhỏ, label `Sandcastle`, acceptance criteria rõ.
- [ ] `codex login status` trả về "Logged in using ChatGPT" (reviewer cần nó).
- [ ] Nhánh hiện tại **không phải** `main`/`master`, hoặc dùng `--merge-mode pr`.
- [ ] Chạy `npm run factory:plan` và đồng ý với lựa chọn của planner.
- [ ] Chạy `npm run factory -- --rounds 1 --max-parallel 1 --merge-mode pr` để quan sát một vòng đầy đủ, đọc report, rồi mới mở rộng.
