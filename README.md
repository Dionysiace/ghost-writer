<p align="center">
  <img src="src-tauri/icons/128x128.png" width="96" height="96" alt="Ghost Writer Icon" />
</p>

# Ghost Writer

开发目的：喜欢VSCode的智能补全，但是不想打开整个IDE、新建工程

轻量级单文件实时续写桌面编辑器，专为 `.md` / `.txt` 纯粹写作设计：打开即写，停顿即续，`Tab` 采纳。

由Gemini构建。

## 下载与使用

1. 前往本仓库右侧的 **Releases** 页面，下载最新发布的 Windows 版本（`.exe` 或 `.msi`）。
2. 双击直接运行，无需安装额外依赖环境。
3. 打开文档：
   - 直接在空白草稿中开始写作；
   - 或将 `.md` / `.txt` 文件拖进窗口直接打开，也可通过 **文件 → 打开** 选择文件。
4. 配置模型：
   - 点击顶部菜单 **设置 → 模型设置**；
   - 填写接口地址、模型名称与 API Key（本地模型可留空），点击 **测试连接** 验证通过后点击 **应用** 即可。

## 主要功能

- **实时句尾续写**：输入停顿后自动在光标处以灰色幽灵文字提示当前句子的后半段，不干扰正常输入，也不影响 `Ctrl+Z` 撤销。
- **内联 Markdown 实时预览**：类似Obsidian的渲染行为，在单一编辑区内所见即所得呈现标题、加粗、斜体、列表、引用、代码与链接；光标移到某一行时自动展开源码方便修改。
- **单文件桌面体验**：支持行号、自动换行、字体与字号切换、查找与替换、跳转行号、窗口尺寸记忆、关闭前未保存提醒与外部修改防覆盖。
- **多格式导出**：支持直接另存或导出为 **Word (`.docx`)** 与 **PDF (`.pdf`)**。
- **中英文界面**：在 **设置** 菜单中可随时切换中文 / English。

## 常用快捷键

| 快捷键 | 功能 |
| --- | --- |
| `Tab` | 有续写提示时采纳整句；无提示时缩进 |
| `Shift+Tab` | 取消缩进 |
| `Alt+→` | 逐词采纳续写内容 |
| `Esc` | 取消当前续写提示 |
| `Ctrl+N` / `Ctrl+O` | 新建 / 打开文件 |
| `Ctrl+S` / `Ctrl+Shift+S` | 保存 / 另存为（支持 `.md` / `.txt` / `.docx` / `.pdf`） |
| `Ctrl+F` / `Ctrl+H` | 查找 / 替换 |
| `Ctrl+G` | 跳转到指定行 |
| `Ctrl+=` / `Ctrl+-` / `Ctrl+0` | 放大 / 缩小 / 重置字号 |

## 常见模型配置参考

在 **设置 → 模型设置** 中直接填写 Base URL 即可：

| 服务商 | 接口地址 | 模型示例 |
| --- | --- | --- |
| OpenRouter | `https://openrouter.ai/api/v1` | `openai/gpt-4o-mini` |
| Ollama（本地） | `http://localhost:11434/v1` | `qwen2.5:7b` |
| LM Studio（本地） | `http://localhost:1234/v1` | 本地已加载模型名 |
| DeepSeek | `https://api.deepseek.com` | `deepseek-chat` |
| OpenAI | `https://api.openai.com/v1` | `gpt-4o-mini` |

> **说明**：API Key 与配置仅保存在本机，请求直接发往你配置的模型接口，不经过任何第三方中转。目前发布版面向 Windows 10 / 11，导出 PDF 需系统已安装 Microsoft Edge 或 Chrome，导出 Word 无需安装 Office。

## License

[MIT](./LICENSE)
