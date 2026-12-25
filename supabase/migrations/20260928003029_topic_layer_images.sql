-- Multi-Layer Views: an orthogonal axis to illustration style (see
-- 20260927000000_topic_style_images.sql) letting a topic's illustration be viewed as Exterior,
-- Structure, Mechanical, Electrical, Materials, or Forces/Physics -- see
-- supabase/functions/_shared/infographicPrompt.ts's LayerType. Unlike styles, layers are
-- rendered lazily (only the first time a client asks for one), so there's no "always keep every
-- layer rendered" backfill loop and no backfill needed here: "exterior" is served straight from
-- the existing image_url/style_images, and every other layer is legitimately empty until a
-- client requests it (see ensureTopicLayerImage in _shared/pipeline.ts).
alter table visualpedia_topics
  add column layer_images jsonb not null default '{}'::jsonb,
  -- Advisory lock, same shape as style_render_claimed_at, guarding layer renders on this topic.
  -- A separate column (rather than reusing style_render_claimed_at) because a layer render and a
  -- style backfill can legitimately happen concurrently on the same topic.
  add column layer_render_claimed_at timestamptz;
