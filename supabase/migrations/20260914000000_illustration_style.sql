-- Lets a user pick a rendering style for a generated illustration (e.g. "infographic" vs
-- "sketch" -- see supabase/functions/_shared/infographicPrompt.ts). Deliberately a plain `text`
-- column rather than an enum/check constraint: the set of valid styles lives in
-- infographicPrompt.ts's ILLUSTRATION_STYLES and is validated at the Edge Function layer, so new
-- styles can ship without a migration.

alter table visualpedia_generations
  add column style text not null default 'infographic';

alter table visualpedia_topics
  add column image_style text not null default 'infographic';

alter table visualpedia_notebook_illustrations
  add column image_style text not null default 'infographic';
