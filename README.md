# SD-Bill

SD-Bill is a browser-based invoice studio, hosted as static files on Netlify. Supabase provides email/password accounts, invoice and draft storage, public verification, and optional company branding. The app does not require a Netlify build or a Netlify server.

## Features

- Create, save, retrieve, filter, verify, and export INR or USD invoices.
- Sync invoices, named drafts, and the in-progress autosave to the signed-in account.
- Keep each exported invoice snapshot verifiable even after the invoice is later edited.
- Require a company name for registration and use it as the invoice branding; logo and signature remain optional.
- Let account holders update their company name, logo, and signature.
- Hold new accounts for admin approval; let the admin approve, block, unblock, and send password-reset emails.
- Keep saved invoice branding unchanged when profile branding is edited.

## Supabase setup

1. Create a Supabase project. In **Authentication → Providers**, enable email/password and keep email confirmation enabled. Allow account registration; new accounts start pending admin approval.
2. In **Authentication → URL Configuration**, set the Site URL to the existing Netlify site. Add that URL, your local development URL (for example `http://localhost:8000/**`), and the Netlify Deploy Preview URL pattern to Redirect URLs.
3. Run [`supabase/setup.sql`](./supabase/setup.sql) in the Supabase SQL Editor. It creates the profile, invoice, export-snapshot, and draft tables; RLS policies; approval/admin functions; the verification RPC; and the public branding-image bucket.
4. Put the project URL and **anon/publishable key** in [`supabase-config.js`](./supabase-config.js). The anon key is intended for browser use. **Never put a `service_role` key in this file or any frontend file.**
5. Link the Supabase CLI to the project and deploy the password-reset function:

   ```powershell
   supabase login
   supabase link --project-ref YOUR_PROJECT_REF
   supabase functions deploy admin-reset-password
   ```

   The function checks the caller’s active admin profile before sending a reset email. It does not expose or set a user’s password and does not require a service-role key.
6. Open the app and create the first account using `deysagar1999@gmail.com`. Confirm that email; the database trigger promotes that verified address to the active admin. If the account was already verified before you installed the schema, rerun the bootstrap `UPDATE public.profiles ...` statement at the end of [`supabase/setup.sql`](./supabase/setup.sql).
7. Test with a Netlify Deploy Preview before publishing to the existing site. Deploy the static root as usual; there is no build command or Netlify function to configure.

## Data behavior

The first cloud login starts fresh. Existing IndexedDB invoices, named local drafts, and the previous browser autosave are **not uploaded or overwritten**. They remain in that browser but are not shown in the cloud vault. If you want to migrate them later, export a JSON backup using the previous app version before replacing it, then use the new vault’s JSON import. New cloud autosaves and named drafts sync to the signed-in account.

Invoices and drafts are protected by row-level security and are private to their owner. Verification links reveal only a summary unless a valid code is supplied. Exported PDFs include the code and the specific snapshot hash; verification checks that exact historical snapshot. Logos and signatures are stored in Supabase Storage so invoice branding remains available across devices. Removing or replacing profile branding affects new invoices; old image files are retained so existing invoices and exports keep their original branding.

The admin can only trigger a user password-reset email. Supabase does not allow an admin to view a password; the account holder chooses the replacement password through the reset link.

## Local development

From the project directory, run:

```powershell
python -m http.server 8000
```

Open <http://localhost:8000>. Supabase must be configured for account/cloud features. If the CDN is unavailable, PDF export can use the browser print dialog.
