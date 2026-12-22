# 内置文档工具来源整理与独立核验说明

> 本文档记录 `runtime/pi/skills/{docx,pdf,pptx,xlsx}` 的上游版本、许可文件、本地迁移改动、嵌入标准 Schema 归属、独立比对方法与功能回归情况。内容仅作事实与工程溯源记录，**不直接构成法律结论**。

## 1. 上游来源与版本选定

原先仓库内的 186 个文件源自 `anthropics/skills` 早期提交 `3d59511518591fa82e6cfcf0438d68dd5dad3e76`（2026-02-25），当时四个 Office 技能附带限制第三方分发的旧条款。经核实 GitHub 上游仓库 [`anthropics/skills`](https://github.com/anthropics/skills) 的实际提交历史：

| 上游提交 SHA | 提交时间 (UTC) | PR / 说明 | 与四个文档技能的关系 |
| --- | --- | --- | --- |
| `3d59511518591fa82e6cfcf0438d68dd5dad3e76` | `2026-02-25T04:28:38Z` | PR #465 (`chore: export latest skills`) | 旧版本来源（旧限制条款），已整体淘汰 |
| `2c5958ecac7cee2b583967a2c4981d0f4a75c579` | `2026-11-06T22:32:28Z` | PR #2146 (`Move Office skills to the Apache 2.0 license`) | 上游正式将 `docx`、`pdf`、`pptx`、`xlsx` 切换至 Apache License 2.0 |
| `1780c5e5a552fd4d1c9d6a7b0cab26b0c2bef064` | `2026-11-14T15:16:42Z` | PR #2217 (`Update docx, pptx, xlsx, and pdf skills`) | 更新四项技能，将 `pdf/forms.md`、`pdf/reference.md` 规范命名为 `FORMS.md`、`REFERENCE.md`，新增 `pptx/scripts/slide_text.py` 与 `apply_theme.js` |
| **`e4bb5d960d87126ff3b3a8af1a104b7db67560ba`** | **`2026-11-16T14:22:47Z`** | **PR #2221 (`Update docx, pptx and xlsx skills`)** | **本次统一取源的锚定提交**（截至 2026-12-04 上游 `main` 上影响四项技能的最近提交） |

本次实施**未采用仅替换 `LICENSE.txt` 的做法**，而是从 Git 索引与工作树先整体移除旧目录，再从 `anthropics/skills@e4bb5d960d87126ff3b3a8af1a104b7db67560ba` 完整重新取源全部 184 个文件（移除已淘汰的 16 个旧文件，包括 `office/pack.py`、`office/unpack.py`、`office/helpers/merge_runs.py`、`office/helpers/simplify_redlines.py`、`pptx/editing.md`、`pptx/pptxgenjs.md` 及小写 `pdf/forms.md`、`pdf/reference.md`；引入上游 14 个新/更名文件，包括 `docx/scripts/merge_runs.py`、`pdf/FORMS.md`、`pdf/REFERENCE.md`、`pptx/scripts/apply_theme.js`、`pptx/scripts/slide_text.py` 及 `office/helpers/pptx_{chart,slide,theme}.py`）。

## 2. 文件清单与本地迁移改动

全部 184 个文件的路径、来源分类、本机 SHA-256 与上游 SHA-256 均记录在 [OFFICE_SKILLS_PROVENANCE.json](../runtime/pi/skills/OFFICE_SKILLS_PROVENANCE.json)，第三方归属与通知记录在 [THIRD_PARTY_NOTICES](../runtime/pi/skills/THIRD_PARTY_NOTICES)：

- **179 个上游原样文件（`upstream-verbatim`）**：与 `anthropics/skills@e4bb5d960d87126ff3b3a8af1a104b7db67560ba` 逐字节一致，完整保留 4 份 Apache License 2.0 `LICENSE.txt`、上游脚本（含 `pptx/scripts/apply_theme.js`）及全部模板与 Schema 文件。
- **5 个本地独立迁移文件（`upstream-modified`）**：均在文件内保留显著变更说明（Apache 2.0 §4(b)），新增代码不加注释：
  1. [runtime/pi/skills/docx/SKILL.md](../runtime/pi/skills/docx/SKILL.md)：保留 `license: Complete terms in LICENSE.txt`，将 YAML frontmatter `description` 中文化（覆盖 `.docx`/`.dotx`），将上游沙箱 `preinstalled`/自动安装措辞改为按需检查依赖、缺失明确提示且未经允许不全局安装或修改系统，文末附 Modification Notice。
  2. [runtime/pi/skills/docx/scripts/accept_changes.py](../runtime/pi/skills/docx/scripts/accept_changes.py)：迁移原本地跨平台临时目录修复（将硬编码 `/tmp/libreoffice_docx_profile` 改为 `tempfile.gettempdir()` 与 `Path.resolve().as_uri()`），并在 `argparse.ArgumentParser(epilog=...)` 声明变更说明。
  3. [runtime/pi/skills/pdf/SKILL.md](../runtime/pi/skills/pdf/SKILL.md)：保留 `license: Complete terms in LICENSE.txt` 以及大写 `FORMS.md` / `REFERENCE.md` 引用，中文化 `description`，迁移原有 PDF 只读路由规则（简单阅读/摘要优先内置 `Read` 工具且不写脚本；超过 100 页在 `markitdown` 可用时优先使用），并将缺失 `markitdown` 及其他可选工具改为按需检查、缺失明确提示、未经允许不全局安装或修改系统，文末附 Modification Notice。
  4. [runtime/pi/skills/pptx/SKILL.md](../runtime/pi/skills/pptx/SKILL.md)：保留 `license: Complete terms in LICENSE.txt`，中文化 `description`（覆盖 `.pptx`/`.potx`），移除 `preinstalled`/自动安装假设并改为按需检查、缺失明确提示、未经允许不全局安装或修改系统，文末附 Modification Notice。
  5. [runtime/pi/skills/xlsx/SKILL.md](../runtime/pi/skills/xlsx/SKILL.md)：保留 `license: Complete terms in LICENSE.txt`，中文化 `description`（覆盖 `.xlsx`/`.xlsm`/`.xltx`/`.csv`/`.tsv`），移除 `preinstalled`/自动安装假设并改为按需检查、缺失明确提示（含 `soffice` 缺失时不可假定公式已重算）、未经允许不全局安装或修改系统，文末附 Modification Notice。

## 2.1 桌面交付包内置内容与外部依赖原则

经核查 [scripts/build-desktop.mjs](../scripts/build-desktop.mjs) 与 [runtime/pi/package.json](../runtime/pi/package.json)，桌面客户端安装包仅打包锁定版本 Node.js/npm、`@earendil-works/pi-coding-agent` 以及技能指令、脚本与 Schema 文件，**不预装**以下外部依赖：

- Node 包：`docx`、`pptxgenjs`、`react-icons`、`react`、`react-dom`、`sharp`、`pdf-lib`
- Python 运行时及包：`openpyxl`、`pandas`、`markitdown`、`python-pptx`、`Pillow`、`defusedxml`、`lxml`、`pypdf`、`pdfplumber`、`reportlab`、`pypdfium2`、`pytesseract`、`pdf2image`
- 系统命令行工具：LibreOffice（`soffice`）、`pandoc`、Poppler（`pdftoppm`、`pdfinfo`、`pdftotext`、`pdfimages`）、`qpdf`、`pdftk`

因此四项技能指令均遵循统一桌面原则：
1. **按需检查**：调用前先检查本机是否具备对应命令或库（只读 PDF 仍优先使用内置 `Read` 工具，不依赖外部工具）。
2. **缺失明确提示**：若所需依赖缺失（例如缺少 `soffice` 导致无法本地重算表格公式或无法将 `.docx`/`.pptx` 渲染为图片预览），向用户明确说明缺失项及受影响的步骤，不静默假设成功。
3. **未经允许不全局安装或修改系统**：未经用户明确同意，不执行 `npm install -g`、`pip install --user`、`brew install` 或其他修改系统环境的安装动作；经用户批准后优先使用项目目录或隔离临时环境。

## 3. 嵌入第三方 XML Schema 文件归属

上游 `e4bb5d960d87126ff3b3a8af1a104b7db67560ba` 在 `docx`、`pptx`、`xlsx` 各自的 `scripts/office/schemas/` 中包含相同的 39 个 `.xsd` 文件（共 117 份副本），用于 OOXML / OPC 离线结构校验。按上游实际文件头与公开标准来源分类记录如下：

| 路径分组 | 数量（每技能） | 来源与公开声明记录 |
| --- | --- | --- |
| `schemas/ISO-IEC29500-4_2016/xml.xsd` | 1 | W3C XML Namespace Schema（`http://www.w3.org/2001/03/xml.xsd`），保留文件内原 W3C 文档注释，受 W3C Software and Document Notice and License 约束 |
| `schemas/ISO-IEC29500-4_2016/*.xsd`（除 `xml.xsd`） | 26 | ISO/IEC 29500-4:2016 / ECMA-376 4th Edition OOXML Transitional Schema；Ecma International Bylaws §9.4 公开向实现方提供，关联 Microsoft Open Specification Promise 等专利声明 |
| `schemas/ecma/fouth-edition/opc-*.xsd` | 4 | ECMA-376 4th Edition Part 2 Open Packaging Conventions (OPC) Schema |
| `schemas/mce/mc.xsd` | 1 | 保留文件内注释：改编自 Plutext `docx4j` (`xsd/mce/markup-compatibility-2006-MINIMAL.xsd`, Apache License 2.0) |
| `schemas/microsoft/wml-*.xsd` | 7 | Microsoft Open Specifications `[MS-DOCX]` Word 扩展 Schema；Microsoft Open Specifications IPR Notice 声明可在实现中附带或修改分发文档包含的 Schema |

所有 117 份文件均未篡改，按上游 `e4bb5d960d87126ff3b3a8af1a104b7db67560ba` 原样保留并在 [THIRD_PARTY_NOTICES](../runtime/pi/skills/THIRD_PARTY_NOTICES) 中明示来源。

## 4. 独立复核与比对方法

任何复审者可在干净环境中独立拉取上游提交并逐文件、逐大小写核对，不依赖本仓库自述：

```bash
VERIFY_DIR="$(mktemp -d)"
git init -q "$VERIFY_DIR"
git -C "$VERIFY_DIR" remote add origin https://github.com/anthropics/skills.git
git -C "$VERIFY_DIR" fetch --depth=1 origin e4bb5d960d87126ff3b3a8af1a104b7db67560ba

diff -u \
  <(git -C "$VERIFY_DIR" ls-tree -r --name-only e4bb5d960d87126ff3b3a8af1a104b7db67560ba skills/docx skills/pdf skills/pptx skills/xlsx | sed 's|^|runtime/pi/|' | sort) \
  <(git ls-files runtime/pi/skills/docx runtime/pi/skills/pdf runtime/pi/skills/pptx runtime/pi/skills/xlsx | sort)

node scripts/check-repo-invariants.mjs

for f in docx/SKILL.md docx/scripts/accept_changes.py pdf/SKILL.md pptx/SKILL.md xlsx/SKILL.md; do
  echo "=== DIFF $f ==="
  diff -u <(git -C "$VERIFY_DIR" show "e4bb5d960d87126ff3b3a8af1a104b7db67560ba:skills/$f") "runtime/pi/skills/$f" || true
done

rm -rf "$VERIFY_DIR"
```

核验要点：
1. 第一条 `diff` 确认 Git 索引中的实际文件名大小写（特别是 Linux 区分大小写敏感的 `runtime/pi/skills/pdf/FORMS.md` 与 `REFERENCE.md`）与上游树 184/184 完全一致，且无残留的 `pack.py`、`unpack.py`、`forms.md`、`reference.md` 等旧路径。
2. `node scripts/check-repo-invariants.mjs` 校验全部 184 个文件的磁盘 SHA-256 与 [OFFICE_SKILLS_PROVENANCE.json](../runtime/pi/skills/OFFICE_SKILLS_PROVENANCE.json) 一一匹配，校验 4 份 `LICENSE.txt` 均为 Apache License 2.0 且不含旧限制条款，并仅对经 SHA-256 核验未改动的上游原样文件（如 `pptx/scripts/apply_theme.js`）豁免新增代码无注释检查。
3. 第三步 `diff` 展示全部 5 个本地改动文件的精确逐行差异，其余 179 个文件与上游提交逐字节相同。
