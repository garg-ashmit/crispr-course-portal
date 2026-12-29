class Transient(Exception):
    """Infrastructure trouble (S3, database, ClamAV, broker). The message is retried, then dead-lettered."""


class Poison(Exception):
    """The message itself is unusable. It goes straight to the dead-letter queue."""
