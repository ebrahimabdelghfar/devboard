# Devboard

A sprint board for small teams. It runs as a static site on GitHub Pages, and Supabase (free tier) handles accounts and data.

- People sign up and sign in with email and password.
- Each project has its own members, backlog, sprints and board.
- The board has four columns: New, Active, In review and Done. Cards move by drag and drop, or with the arrow buttons on each card for keyboard users.
- Changes made by one person show up on everyone else's open board without a reload.

## Who can do what

| | Admin (you) | Team leader | Member |
|---|---|---|---|
| Create, rename, delete projects | yes | | |
| Add and remove project members | yes | | |
| Choose team leaders | yes | | |
| Choose who can manage sprints | yes | | |
| Create, start, complete sprints | yes | yes | only if the admin allows it |
| Create, edit, move work items | yes | yes | yes |
| Delete work items | any | any in their project | their own |

These rules are enforced in the database by Postgres row-level security (`supabase/schema.sql`), so the browser cannot get around them. Nobody can make themselves admin from the app.

## Setup (about 10 minutes)

1. **Create a Supabase project** at [supabase.com](https://supabase.com) (the free plan is enough).
2. **Create the tables.** In the Supabase dashboard, open SQL Editor, paste all of `supabase/schema.sql` and click Run.
3. **Connect the site.** Under Project Settings > API, copy the Project URL and the `anon` `public` key into `js/config.js`. Commit and push.
4. **Allow the site's address.** Under Authentication > URL Configuration, set Site URL to `https://ebrahimabdelghfar.github.io/devboard/` and add the same address to Redirect URLs.
5. **Turn on GitHub Pages.** In the GitHub repository, open Settings > Pages and choose Deploy from a branch, branch `main`, folder `/ (root)`.
6. **Make yourself admin.** Open the site and sign up. Then run this once in the Supabase SQL Editor, using your own email:

   ```sql
   update public.profiles set is_admin = true where email = 'you@example.com';
   ```

   Reload the site. You now see People and roles and the New project button.

## Day-to-day use

1. Send teammates the sign-up link from People and roles.
2. Create a project, then add people from its Members tab. Pick a team leader there, and tick Can manage sprints for anyone else who should plan sprints.
3. The team leader creates a sprint and starts it. The team then adds work items and moves them across the board.
4. Completing a sprint sends its unfinished items back to the backlog.

## Notes

- **Confirmation emails.** Supabase confirms new accounts by email. Its built-in mail service sends only a few emails an hour. For a larger team, add your own SMTP server under Authentication > Emails, or turn off Confirm email under Authentication > Sign In / Providers > Email.
- **Paused projects.** Supabase pauses free projects after a week with no activity. Restore yours from the dashboard if that happens.
- **Removing an account** is done in the Supabase dashboard under Authentication > Users. Deleting a user there also removes them from every project.
- **Running locally:** run `python3 -m http.server` in this folder and open `http://localhost:8000`. Add that address to Redirect URLs in Supabase too.
