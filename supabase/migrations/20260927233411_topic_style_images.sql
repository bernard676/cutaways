-- Every generated topic now always ends up with every illustration style rendered, instead of
-- just whichever one was picked/defaulted at creation -- the client no longer asks the user to
-- choose a style, it shows all of them. Plain jsonb keyed by style (matching image_style's "no
-- migration needed for a new style" philosophy -- see 20260914000000_illustration_style.sql)
-- rather than one column per style.
alter table visualpedia_topics
  add column style_images jsonb not null default '{}'::jsonb,
  -- Advisory lock so a topic being opened by a client (ensureTopicImage backfill) doesn't race
  -- the generation pipeline's own background render of the same missing style. A timestamp
  -- rather than a plain boolean so a claim can never wedge a topic forever if the process
  -- holding it dies mid-render -- see claimStyleRendering in _shared/pipeline.ts.
  add column style_render_claimed_at timestamptz;

-- Backfill: seed the map from whatever's already rendered so existing topics don't regress to
-- "zero styles available" the moment this ships. The still-missing style renders lazily the
-- next time each topic is opened.
update visualpedia_topics
set style_images = jsonb_build_object(
  image_style, jsonb_build_object('url', image_url, 'storagePath', image_storage_path)
)
where image_url is not null;
