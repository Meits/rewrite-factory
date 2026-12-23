/* тимчасова таблиця не лишається */
CREATE TEMP TABLE scratch (id int);
DROP TABLE IF EXISTS pg_temp.scratch;
DROP TABLE IF EXISTS old_stuff;
ALTER TABLE tokens RENAME TO api_tokens;
CREATE TABLE unused_table (id int);
