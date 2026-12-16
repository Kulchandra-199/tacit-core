"""tacit-channel (MIT). The end-to-end design has not had an independent review. See docs/THREAT-MODEL.md."""
from . import crypto
from .client import (EPOCH_GRACE_MS, INVITE_PREFIX, KEY_KEEP_MS, Channel, ChannelError, OwnerClient, clean_text, make_invite,
                     make_link, parse_invite, parse_link, INVITE_HEADER, invite_header, invite_message)
from .vault import Vault

__version__ = "0.1.0"
__all__ = ["Channel", "ChannelError", "OwnerClient", "Vault", "crypto", "clean_text", "make_link", "parse_link", "make_invite",
           "parse_invite", "INVITE_PREFIX", "EPOCH_GRACE_MS", "KEY_KEEP_MS", "INVITE_HEADER", "invite_header", "invite_message"]
