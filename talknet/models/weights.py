"""Safe checkpoint loading for TalkNet model weights.

PyTorch checkpoints are pickles. Loading one with the default ``torch.load``
settings can execute arbitrary code embedded in the file, so every checkpoint
must be read with ``weights_only=True``. That mode only accepts tensors and
plain container types and refuses the class instances a malicious pickle needs.
"""

import torch


def load_state_dict(path: str, device: str):
    """Load a tensor-only checkpoint without unpickling arbitrary objects."""
    try:
        return torch.load(path, map_location=device, weights_only=True)
    except TypeError as exc:
        # Older torch releases do not accept weights_only. Refuse the file
        # instead of falling back to the unsafe default.
        raise RuntimeError(
            "Safe checkpoint loading requires PyTorch 2.0 or newer; "
            "refusing to load model weights with an unsafe unpickler."
        ) from exc
