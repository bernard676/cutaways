-- Default cross-sections: like styles (20260927233411_topic_style_images.sql), every topic is
-- meant to always have a horizontal and vertical section (at the midpoint, position 0.5) pre-
-- rendered for each illustration style, so they can live in the carousel without the user ever
-- having to open the cross-section picker. Keyed [style][orientation] -> {url, storagePath},
-- mirroring style_images/layer_images. The ad-hoc, arbitrary-position picker in
-- generate-cross-section/pipeline.ts's generateCrossSection stays unpersisted -- only these two
-- fixed default planes per style are ever written here.
alter table visualpedia_topics
  add column cross_section_images jsonb not null default '{}'::jsonb,
  -- Advisory lock, same shape/semantics as style_render_claimed_at and layer_render_claimed_at,
  -- guarding the default cross-section backfill loop on this topic. Its own column because a
  -- cross-section backfill can legitimately race either of the other two renders.
  add column cross_section_render_claimed_at timestamptz;
