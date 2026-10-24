# 文档入库实现说明

本文记录当前代码实现；流程设计以 `10-workflow-v2-agent-driven.md` 为参考。实现采用“Skill + 普通 CLI + 薄 Cognee Extension”，没有把每个阶段都做成 Pi 工具。

## 组件

| 组件 | 位置 | 职责 |
| --- | --- | --- |
| 工作流 Skill | `.pi/skills/document-ingest/SKILL.md` | 主 Agent 编排、语义判断、确认点、Subagent prompt、续跑规则 |
| 确定性 CLI | `scripts/ingest.py` | stage 0–5 的哈希、状态锁、转换落盘、归档、切片、分块和语境写盘 |
| MinerU Extension | `extensions/mineru/` | PDF 转 Markdown 和图片 |
| Subagent Extension | `extensions/subagent/` | 分块边界和语境生成 |
| Cognee Extension | `extensions/cognee/` | stage 6–7 的 multipart add、pipeline 轮询、cognify |

CLI 仅使用 Python 标准库，不需要安装 Python 包，也不调用 LLM 或 cognee。

## 部署

1. 准备 Python 3.10+ 和 Node.js 22+。
2. 复制 `.env.example` 为 `.env`，按环境修改；`.env` 已被 git 忽略。
3. 确保 MinerU、Subagent、Cognee 三个 Extension 被 Pi 加载。
4. 确保 project Skill 被发现，或在 Pi 中显式使用 `/skill:document-ingest`。
5. 在 cognee 中预先创建 `my`、`tzvtc-fw`、`others`；扩展不会自动建集。
6. 确认服务端 cognify 默认 chunk size 已调大，否则仍可能二次切分。

开发时也可显式加载：

```bash
pi \
  --extension ./extensions/mineru/index.ts \
  --extension ./extensions/subagent/index.ts \
  --extension ./extensions/cognee/index.ts \
  --skill ./.pi/skills/document-ingest
```

## CLI 命令

```text
discover                 选择 inbox 文件、计算 sha256、创建或定位状态
convert                  接收文本或 MinerU 产物，生成 work/doc.md
analyze-input            提供头部、文号候选和发文特征，不调用 LLM
record-analysis          校验并冻结主 Agent 的语义判断
archive                  原子组装 kb 文档目录并归档原件
slice                    按 UTF-8 字节和行边界生成 slice
write-chunks             校验 Subagent 边界并追加 chunk
chunk-fallback           最后空行兜底，保证 cursor 推进
context-input            提供头尾节选和当前 chunk
write-context            单行化、截断并逐块写入语境
skip-context             记录语境生成失败并保留原文
status / list            查询状态与续跑入口
pause / fail             记录人工暂停或失败
```

所有命令通过 `--root` 指定项目根，默认当前目录。成功输出 JSON 到 stdout，失败输出 JSON 到 stderr。状态更新使用每文档文件锁、临时文件和 `os.replace`；跨命令的完整文件事务以预检、临时目录和清理新建文件实现。

## 验证

```bash
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest -v scripts/test_ingest.py
cd extensions/cognee && npm install && npm run typecheck && npm test
```

离线测试覆盖完整 Markdown 流程、PDF 转换产物接收、切片连续性、无效边界、空行兜底、人工暂停恢复、归档冲突和语境跳过。Cognee 测试使用 mock server，不写正式知识库。

## 运行边界

- 主 Agent 负责“按顺序执行”，CLI 和 Extension 负责各步校验；尚不是无人值守单命令流水线。
- 同一文档使用文件锁；仍不承诺多个终端同时对同一 dataset cognify。
- slice 输出若被截断，减小 slice 后重试；context 输出若被截断，该块跳过语境。两种情况都不能把残缺内容交给 Subagent。
- cognify 和状态均为 dataset 级，不做单文档烟测。
- stage 不回退；409 和重做仍需人工清理旧数据。
