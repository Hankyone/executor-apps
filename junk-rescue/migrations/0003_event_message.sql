-- Links a mistake to its message, so undoing the mistake also removes its feed item.
ALTER TABLE events ADD COLUMN message_id TEXT;
