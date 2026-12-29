# 模型目录（只读复用）

本目录下的两个符号链接指向这台 Mac 上已经下载的模型。它们不复制、不修改原始权重：

- `qwen3-asr-0.6b-8bit` → `mlx-community/Qwen3-ASR-0.6B-8bit`
- `deskforge-gemma4-e4b` → `DeskForge-Gemma4-E4B`（GGUF Q4_K_M + mmproj f16）

如果移动了模型，请创建 `Config/local.json`（不提交）：

```json
{
  "models": {
    "asr_dir": "/absolute/path/to/qwen3-asr-0.6b-8bit",
    "deskforge_model": "/absolute/path/to/DeskForge-Gemma4-E4B.Q4_K_M.gguf",
    "deskforge_mmproj": "/absolute/path/to/DeskForge-Gemma4-E4B.mmproj-f16.gguf"
  }
}
```

或设置环境变量 `VELA_ASR_DIR`、`VELA_DESKFORGE_MODEL`、`VELA_DESKFORGE_MMPROJ`。不需要重新下载模型。
