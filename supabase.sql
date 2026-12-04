-- Eenmalig uitvoeren in Supabase: SQL Editor > plakken > Run.
create table public.maps (
  id text primary key,
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  title text not null default '',
  data jsonb,
  updated bigint not null,
  deleted boolean not null default false
);
alter table public.maps enable row level security;
create policy "alleen eigen mindmaps" on public.maps for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- Bijlagen (later toegevoegd; ook eenmalig uitvoeren): opslagruimte waarin iedere gebruiker alleen bij de eigen map kan.
insert into storage.buckets (id, name, public) values ('bijlagen', 'bijlagen', false) on conflict (id) do nothing;
create policy "alleen eigen bijlagen" on storage.objects for all to authenticated
  using (bucket_id = 'bijlagen' and (storage.foldername(name))[1] = auth.uid()::text)
  with check (bucket_id = 'bijlagen' and (storage.foldername(name))[1] = auth.uid()::text);

-- Claude (later toegevoegd; eenmalig uitvoeren). Hulpfuncties waarmee Claude via de Supabase-connector mindmaps leest en vult.
-- Eigen schema 'claude': niet via de publieke API bereikbaar, alleen voor de database-beheerder (dus de connector).
-- Elke wijziging bewaart eerst de vorige versie in claude.history (laatste 20 per mindmap); claude.undo(id) zet die terug.
-- De app haalt de nieuwe versie binnen bij de volgende sync (openen, terugkeren naar de app of elke minuut).
create schema if not exists claude;
revoke all on schema claude from public, anon, authenticated;

create table if not exists claude.history (
  n bigserial primary key, map_id text not null, data jsonb not null, updated bigint not null, saved_at timestamptz not null default now()
);

create or replace function claude.nid() returns text language sql volatile as
$$ select 'c' || substr(md5(random()::text || clock_timestamp()::text), 1, 13) $$;

-- Pad (voor jsonb_set) naar de tak met dit id, bijv. {root,children,2}; null als hij niet bestaat.
create or replace function claude.path(node jsonb, nid text, base text[] default '{root}') returns text[] language plpgsql immutable as $$
declare i int; p text[];
begin
  if node->>'id' = nid then return base; end if;
  for i in 0 .. coalesce(jsonb_array_length(node->'children'), 0) - 1 loop
    p := claude.path(node->'children'->i, nid, base || array['children', i::text]);
    if p is not null then return p; end if;
  end loop;
  return null;
end $$;

-- Leesbare boom met ids: één regel per tak, ingesprongen; gebruik dit om te lezen (afbeeldingen e.d. blijven weg).
create or replace function claude.outline(map_id text) returns text language plpgsql stable as $$
declare d jsonb;
begin
  select data into d from public.maps where id = map_id and not deleted;
  if d is null then raise exception 'mindmap % bestaat niet', map_id; end if;
  return claude.lines(d->'root', 0);
end $$;
create or replace function claude.lines(node jsonb, depth int) returns text language plpgsql immutable as $$
declare r text; c jsonb;
begin
  r := repeat('  ', depth) || '- ' || coalesce(node->>'text', '') || '  [' || (node->>'id') || ']'
    || case when node ? 'prio' then ' prio ' || (node->>'prio') else '' end
    || case when node ? 'task' then ' taak' || case when (node->'task'->>'done')::boolean then ' (klaar)' else '' end
         || coalesce(' deadline ' || (node->'task'->>'due'), '') else '' end
    || case when node ? 'map' then ' → mindmap ' || (node->>'map') else '' end
    || case when node ? 'link' then ' link ' || (node->>'link') else '' end
    || case when node ? 'note' then E'\n' || repeat('  ', depth + 2) || 'notitie: ' || replace(node->>'note', E'\n', ' / ') else '' end;
  for c in select * from jsonb_array_elements(coalesce(node->'children', '[]')) loop
    r := r || E'\n' || claude.lines(c, depth + 1);
  end loop;
  return r;
end $$;

-- Opslaan: vorige versie bewaren, tijdstip ophogen (zodat de app hem overneemt), titel = tekst van de root.
create or replace function claude.save(mid text, d jsonb) returns void language plpgsql as $$
declare now_ms bigint := (extract(epoch from clock_timestamp()) * 1000)::bigint;
begin
  insert into claude.history (map_id, data, updated) select id, data, updated from public.maps where id = mid and data is not null;
  delete from claude.history where history.map_id = mid and n not in (select h.n from claude.history h where h.map_id = mid order by n desc limit 20);
  d := d || jsonb_build_object('updated', now_ms, 'title', coalesce(nullif(trim(d->'root'->>'text'), ''), 'Naamloos'));
  update public.maps set data = d, title = d->>'title', updated = now_ms where id = mid and not deleted;
  if not found then raise exception 'mindmap % bestaat niet', mid; end if;
end $$;
create or replace function claude.get(map_id text) returns jsonb language plpgsql stable as $$
declare d jsonb;
begin
  select data into d from public.maps where id = map_id and not deleted;
  if d is null then raise exception 'mindmap % bestaat niet', map_id; end if;
  return d;
end $$;
create or replace function claude.find(d jsonb, node_id text) returns text[] language plpgsql immutable as $$
declare p text[] := claude.path(d->'root', node_id);
begin
  if p is null then raise exception 'tak % bestaat niet', node_id; end if;
  return p;
end $$;

-- Nieuwe tak onder parent_id (zelfde regels als de app: kind van de root krijgt een kant en kleur). Geeft het nieuwe id terug.
create or replace function claude.add(map_id text, parent_id text, txt text, note text default null) returns text language plpgsql as $$
declare d jsonb := claude.get(map_id); p text[] := claude.find(d, parent_id); par jsonb; kids jsonb; c jsonb; lefts int;
begin
  par := d #> p; kids := coalesce(par->'children', '[]');
  c := jsonb_build_object('id', claude.nid(), 'text', txt, 'children', '[]'::jsonb);
  if note is not null and note <> '' then c := c || jsonb_build_object('note', note); end if;
  if p = '{root}' then
    select count(*) filter (where k->>'side' = 'left') into lefts from jsonb_array_elements(kids) k;
    c := c || jsonb_build_object('side', case when lefts < jsonb_array_length(kids) - lefts then 'left' else 'right' end,
      'color', (select coalesce(max(coalesce((k->>'color')::int, 0) + 1), 0) from jsonb_array_elements(kids) k));
  end if;
  d := jsonb_set(d, p || '{children}'::text[], kids || jsonb_build_array(c));
  if par ? 'collapsed' then d := d #- (p || '{collapsed}'::text[]); end if;
  perform claude.save(map_id, d);
  return c->>'id';
end $$;

create or replace function claude.rename(map_id text, node_id text, txt text) returns void language plpgsql as $$
declare d jsonb := claude.get(map_id);
begin perform claude.save(map_id, jsonb_set(d, claude.find(d, node_id) || '{text}'::text[], to_jsonb(txt))); end $$;

-- Notitie zetten; lege tekst of null haalt hem weg.
create or replace function claude.note(map_id text, node_id text, note text) returns void language plpgsql as $$
declare d jsonb := claude.get(map_id); p text[] := claude.find(d, node_id);
begin
  if coalesce(note, '') = '' then d := d #- (p || '{note}'::text[]); else d := jsonb_set(d, p || '{note}'::text[], to_jsonb(note)); end if;
  perform claude.save(map_id, d);
end $$;

-- Tak (met alles eronder) verwijderen.
create or replace function claude.remove(map_id text, node_id text) returns void language plpgsql as $$
declare d jsonb := claude.get(map_id); p text[] := claude.find(d, node_id);
begin
  if p = '{root}' then raise exception 'de root kan niet weg'; end if;
  perform claude.save(map_id, d #- p);
end $$;

-- Tak verplaatsen naar een andere ouder (achteraan).
create or replace function claude.move(map_id text, node_id text, parent_id text) returns void language plpgsql as $$
declare d jsonb := claude.get(map_id); p text[] := claude.find(d, node_id); node jsonb; np text[]; kids jsonb;
begin
  if p = '{root}' then raise exception 'de root kan niet verplaatst worden'; end if;
  node := d #> p;
  if claude.path(node, parent_id, '{}') is not null then raise exception 'kan niet onder zichzelf'; end if;
  d := d #- p; np := claude.find(d, parent_id);
  node := node - 'side';
  if np = '{root}' then node := node || jsonb_build_object('side', 'right'); end if;
  kids := coalesce(d #> (np || '{children}'::text[]), '[]');
  perform claude.save(map_id, jsonb_set(d, np || '{children}'::text[], kids || jsonb_build_array(node)));
end $$;

-- Nieuwe lege mindmap (folder bijv. 'Werk' of 'Werk/RVO'). Geeft het id terug.
create or replace function claude.new_map(title text, folder text default null) returns text language plpgsql as $$
declare mid text := claude.nid(); now_ms bigint := (extract(epoch from clock_timestamp()) * 1000)::bigint; d jsonb; owner uuid;
begin
  select user_id into owner from public.maps group by user_id order by count(*) desc limit 1;
  if owner is null then select id into owner from auth.users order by created_at limit 1; end if;
  d := jsonb_build_object('id', mid, 'title', title, 'updated', now_ms, 'root', jsonb_build_object('id', claude.nid(), 'text', title, 'children', '[]'::jsonb));
  if coalesce(folder, '') <> '' then d := d || jsonb_build_object('folder', folder); end if;
  insert into public.maps (id, user_id, title, data, updated) values (mid, owner, title, d, now_ms);
  return mid;
end $$;

-- Laatste wijziging van Claude (of de laatst bewaarde versie) terugzetten.
create or replace function claude.undo(mid text) returns void language plpgsql as $$
declare h claude.history; now_ms bigint := (extract(epoch from clock_timestamp()) * 1000)::bigint;
begin
  select * into h from claude.history where history.map_id = mid order by n desc limit 1;
  if not found then raise exception 'geen eerdere versie van %', mid; end if;
  update public.maps set data = h.data || jsonb_build_object('updated', now_ms), title = h.data->>'title', updated = now_ms where id = mid;
  delete from claude.history where n = h.n;
end $$;

revoke all on all functions in schema claude from public, anon, authenticated;
revoke all on all tables in schema claude from public, anon, authenticated;
