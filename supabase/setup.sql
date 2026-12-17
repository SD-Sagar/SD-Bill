create table if not exists public.profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  display_name text not null default ''
    check (length(btrim(display_name)) between 1 and 120),
  company_name text not null default ''
    check (length(company_name) <= 160),
  logo_path text,
  signature_path text,
  account_status text not null default 'pending'
    check (account_status in ('pending', 'active', 'blocked')),
  is_admin boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.invoices (
  invoice_number text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  doc_status text not null default 'PAID'
    check (doc_status in ('PAID', 'DUE', 'PARTIAL')),
  currency text not null default 'INR'
    check (currency in ('INR', 'USD')),
  grand_total numeric(14, 2) not null default 0,
  hash_version integer not null default 3,
  integrity_hash text not null,
  verify_code text not null,
  payload jsonb not null,
  last_exported_at timestamptz,
  last_exported_hash text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.invoice_exports (
  id bigint generated always as identity primary key,
  invoice_number text not null references public.invoices(invoice_number) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  doc_status text not null default 'PAID',
  grand_total numeric(14, 2) not null default 0,
  hash_version integer not null,
  integrity_hash text not null,
  payload jsonb not null,
  exported_at timestamptz not null default now()
);

create table if not exists public.drafts (
  draft_id text not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  source_id text,
  data jsonb not null,
  saved_at timestamptz not null default now(),
  primary key (user_id, draft_id)
);

alter table public.invoice_exports
  add column if not exists doc_status text not null default 'PAID';
alter table public.invoice_exports
  add column if not exists grand_total numeric(14, 2) not null default 0;

create or replace function public.touch_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists profiles_touch_updated_at on public.profiles;
create trigger profiles_touch_updated_at
  before update on public.profiles
  for each row execute function public.touch_updated_at();

drop trigger if exists invoices_touch_updated_at on public.invoices;
create trigger invoices_touch_updated_at
  before update on public.invoices
  for each row execute function public.touch_updated_at();

create index if not exists idx_invoices_user_updated
  on public.invoices (user_id, updated_at desc);
create index if not exists idx_invoice_exports_invoice_hash
  on public.invoice_exports (invoice_number, integrity_hash);
create index if not exists idx_drafts_user_saved
  on public.drafts (user_id, saved_at desc);

create or replace function public.create_profile_for_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (
    user_id, email, display_name, company_name, account_status, is_admin
  )
  values (
    new.id,
    coalesce(new.email, ''),
    left(coalesce(new.raw_user_meta_data ->> 'company_name', ''), 120),
    coalesce(new.raw_user_meta_data ->> 'company_name', ''),
    case
      when lower(coalesce(new.email, '')) = lower('deysagar1999@gmail.com')
        and new.email_confirmed_at is not null then 'active'
      else 'pending'
    end,
    lower(coalesce(new.email, '')) = lower('deysagar1999@gmail.com')
      and new.email_confirmed_at is not null
  )
  on conflict (user_id) do update
    set email = excluded.email,
        updated_at = now();
  return new;
end;
$$;

drop trigger if exists create_profile_after_signup on auth.users;
create trigger create_profile_after_signup
  after insert on auth.users
  for each row execute function public.create_profile_for_new_user();

create or replace function public.promote_verified_owner()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if lower(coalesce(new.email, '')) = lower('deysagar1999@gmail.com')
    and new.email_confirmed_at is not null then
    update public.profiles
    set is_admin = true, account_status = 'active', updated_at = now()
    where user_id = new.id
      and lower(email) = lower('deysagar1999@gmail.com');
  end if;
  return new;
end;
$$;

drop trigger if exists promote_verified_owner_after_confirmation on auth.users;
create trigger promote_verified_owner_after_confirmation
  after update of email, email_confirmed_at on auth.users
  for each row execute function public.promote_verified_owner();

create or replace function public.is_active_account()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.profiles p
    where p.user_id = auth.uid()
      and p.account_status = 'active'
  );
$$;

create or replace function public.is_admin_account()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.profiles p
    where p.user_id = auth.uid()
      and p.account_status = 'active'
      and p.is_admin
  );
$$;

create or replace function public.can_manage_brand_assets()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.profiles p
    where p.user_id = auth.uid()
      and p.account_status in ('pending', 'active')
  );
$$;

alter table public.profiles enable row level security;
alter table public.invoices enable row level security;
alter table public.invoice_exports enable row level security;
alter table public.drafts enable row level security;

revoke all on public.profiles from anon, authenticated;
grant select on public.profiles to authenticated;
grant update (display_name, company_name, logo_path, signature_path)
  on public.profiles to authenticated;
grant select, insert, update, delete
  on public.invoices, public.invoice_exports, public.drafts to authenticated;

drop policy if exists "Read own profile or admin directory" on public.profiles;
create policy "Read own profile or admin directory"
  on public.profiles for select to authenticated
  using (user_id = auth.uid() or public.is_admin_account());

drop policy if exists "Update own profile" on public.profiles;
create policy "Update own profile"
  on public.profiles for update to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

drop policy if exists "Owner access to invoices" on public.invoices;
drop policy if exists "Owner full access to invoices" on public.invoices;
create policy "Owner access to invoices"
  on public.invoices for all to authenticated
  using (user_id = auth.uid() and public.is_active_account())
  with check (user_id = auth.uid() and public.is_active_account());

drop policy if exists "Owner access to invoice exports" on public.invoice_exports;
drop policy if exists "Owner full access to exports" on public.invoice_exports;
create policy "Owner access to invoice exports"
  on public.invoice_exports for all to authenticated
  using (user_id = auth.uid() and public.is_active_account())
  with check (user_id = auth.uid() and public.is_active_account());

drop policy if exists "Owner access to drafts" on public.drafts;
create policy "Owner access to drafts"
  on public.drafts for all to authenticated
  using (user_id = auth.uid() and public.is_active_account())
  with check (user_id = auth.uid() and public.is_active_account());

create or replace function public.admin_set_user_status(
  p_user_id uuid,
  p_status text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_status is null or p_status not in ('active', 'blocked') then
    raise exception 'Invalid account status';
  end if;
  if not public.is_admin_account() then
    raise exception 'Administrator access required';
  end if;
  if p_user_id = auth.uid() then
    raise exception 'Administrators cannot change their own access';
  end if;
  if not exists (
    select 1 from public.profiles
    where user_id = p_user_id and not is_admin
  ) then
    raise exception 'Target account not found or is an administrator';
  end if;

  update public.profiles
  set account_status = p_status, updated_at = now()
  where user_id = p_user_id;
end;
$$;

create or replace function public.verify_invoice(
  p_invoice_number text,
  p_code text default null,
  p_hash text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  inv public.invoices%rowtype;
  exp public.invoice_exports%rowtype;
  code_ok boolean;
  has_export boolean := false;
  result_hash text;
  result_version integer;
  result_payload jsonb;
  result_exported_at timestamptz;
begin
  select * into inv
  from public.invoices
  where invoice_number = trim(coalesce(p_invoice_number, ''))
  limit 1;

  if not found then
    return jsonb_build_object('found', false);
  end if;

  code_ok := p_code is not null
    and length(trim(p_code)) > 0
    and inv.verify_code = trim(p_code);

  if p_hash is not null and length(trim(p_hash)) > 0 then
    select * into exp
    from public.invoice_exports
    where invoice_number = inv.invoice_number
      and integrity_hash = trim(p_hash)
    order by exported_at desc
    limit 1;
    has_export := found;
    if not has_export then
      return jsonb_build_object(
        'found', true,
        'exportFound', false,
        'authorizedDetail', code_ok,
        'invoiceNumber', inv.invoice_number
      );
    end if;
    result_hash := exp.integrity_hash;
    result_version := exp.hash_version;
    result_payload := exp.payload;
    result_exported_at := exp.exported_at;
  else
    result_hash := inv.integrity_hash;
    result_version := inv.hash_version;
    result_payload := inv.payload;
    result_exported_at := inv.last_exported_at;
  end if;

  return jsonb_build_object(
    'found', true,
    'exportFound', case
      when p_hash is not null and length(trim(p_hash)) > 0 then has_export
      else null
    end,
    'authorizedDetail', code_ok,
    'invoiceNumber', inv.invoice_number,
    'docStatus', result_payload ->> 'docStatus',
    'currency', result_payload ->> 'currency',
    'grandTotal', result_payload ->> 'grandTotal',
    'hashVersion', result_version,
    'integrityHash', result_hash,
    'exportedAt', result_exported_at,
    'updatedAt', inv.updated_at,
    'payload', case when code_ok then result_payload else null end
  );
end;
$$;

revoke all on function public.admin_set_user_status(uuid, text) from public, anon;
grant execute on function public.admin_set_user_status(uuid, text) to authenticated;
revoke all on function public.is_active_account() from public, anon;
grant execute on function public.is_active_account() to authenticated;
revoke all on function public.is_admin_account() from public, anon;
grant execute on function public.is_admin_account() to authenticated;
revoke all on function public.can_manage_brand_assets() from public, anon;
grant execute on function public.can_manage_brand_assets() to authenticated;
revoke all on function public.create_profile_for_new_user() from public, anon, authenticated;
revoke all on function public.promote_verified_owner() from public, anon, authenticated;
revoke all on function public.touch_updated_at() from public, anon, authenticated;
revoke all on function public.verify_invoice(text, text, text) from public;
grant execute on function public.verify_invoice(text, text, text) to anon, authenticated;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'brand-assets',
  'brand-assets',
  true,
  5242880,
  array['image/png', 'image/jpeg', 'image/webp']
)
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "Users upload own brand assets" on storage.objects;
create policy "Users upload own brand assets"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'brand-assets'
    and (storage.foldername(name))[1] = auth.uid()::text
    and public.can_manage_brand_assets()
  );

drop policy if exists "Users update own brand assets" on storage.objects;
create policy "Users update own brand assets"
  on storage.objects for update to authenticated
  using (
    bucket_id = 'brand-assets'
    and (storage.foldername(name))[1] = auth.uid()::text
    and public.can_manage_brand_assets()
  )
  with check (
    bucket_id = 'brand-assets'
    and (storage.foldername(name))[1] = auth.uid()::text
    and public.can_manage_brand_assets()
  );

drop policy if exists "Users delete own brand assets" on storage.objects;
create policy "Users delete own brand assets"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'brand-assets'
    and (storage.foldername(name))[1] = auth.uid()::text
    and public.is_active_account()
  );

-- Fallback for an owner account that was already verified before this schema
-- was installed. New verified owner registrations are promoted by the trigger.
update public.profiles p
set is_admin = true, account_status = 'active', updated_at = now()
where lower(p.email) = lower('deysagar1999@gmail.com')
  and exists (
    select 1
    from auth.users u
    where u.id = p.user_id
      and u.email_confirmed_at is not null
  );
