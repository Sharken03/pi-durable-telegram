#!/bin/sh
# Make ~/embed on the bot host once: a Python venv and the model files of the meaning search (ops/embed/).
# Usage (on the host): sh app/ops/embed/setup.sh [model_quantized.onnx sentencepiece.bpe.model]
# Without arguments it downloads the two files from Hugging Face. Then: ops/deploy-pi.sh installs the service.
# Run it again to make the model files again from the history now (the vectors are then made again).
set -eu
E="$HOME/embed"
mkdir -p "$E/src"
if [ ! -x "$E/venv/bin/python" ]; then
	python3 -m venv "$E/venv"
	"$E/venv/bin/pip" install --quiet numpy onnx onnxruntime sentencepiece protobuf
fi
ONNX=${1:-$E/src/model_quantized.onnx}
SPM=${2:-$E/src/sentencepiece.bpe.model}
HF=https://huggingface.co
[ -f "$ONNX" ] || curl -fL -o "$ONNX" "$HF/Xenova/multilingual-e5-small/resolve/main/onnx/model_quantized.onnx"
[ -f "$SPM" ] || curl -fL -o "$SPM" "$HF/intfloat/multilingual-e5-small/resolve/main/sentencepiece.bpe.model"
# the running worker reads the table as a memmap: it must not run while the files are written again
RUNNING=0
if systemctl --user is-active --quiet orkestrator-embed 2>/dev/null; then
	RUNNING=1
	systemctl --user stop orkestrator-embed
fi
"$E/venv/bin/python" "$HOME/app/ops/embed/prepare.py" "$ONNX" "$SPM" "$HOME/.local/state/pi-durable-telegram/durable.sqlite" "$E/model"
if [ "$RUNNING" = 1 ]; then
	systemctl --user start orkestrator-embed
else
	echo "model files in $E/model; ops/deploy-pi.sh installs and starts orkestrator-embed"
fi
