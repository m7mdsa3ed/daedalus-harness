"""One module per engine. Each has a `create(options, context)` that answers an `Engine`."""

from importlib import import_module

from ..catalog import Entry
from .base import Context, Engine


def create(entry: Entry, context: Context) -> Engine:
    return import_module(f".{entry.engine}", __package__).create(entry.options, context)
