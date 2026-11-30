-- Minute buckets the error watch has already counted. The next run reads the previous window
-- again; these rows let it count late analytics once instead of once in each overlapping window.
CREATE TABLE error_watch_bucket (
	-- The minute the analytics row counts, in milliseconds since 1970.
	bucket_start INTEGER NOT NULL,
	-- `http-all`, `http-failed`, `worker` or `objects`.
	kind TEXT NOT NULL,
	-- The host or Worker script the row counts.
	name TEXT NOT NULL,
	-- `all` for every HTTP request, otherwise the HTTP or invocation status.
	status TEXT NOT NULL,
	-- Requests or invocations counted in this minute. HTTP failure rows leave this at zero so they
	-- do not count twice in the denominator.
	requests INTEGER NOT NULL,
	-- Failures counted in this minute.
	errors INTEGER NOT NULL,
	PRIMARY KEY (bucket_start, kind, name, status)
);
