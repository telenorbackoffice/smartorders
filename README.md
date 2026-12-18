# Store schedule portal: Netlify deploy

## Folder layout (this matters)
The files must sit in these folders. If everything is dropped at the top level of the repository, Netlify cannot find the site and the deploy fails.

```
netlify.toml
package.json
public/index.html
public/logo.png
public/time-management.svg
public/calendar-bg.json
netlify/functions/api.mjs
netlify/lib/seed.mjs
```

## Who can do what
- **Admin** (you): everything. Fill in schedules, upload Excel, export Excel, copy the previous 2 weeks, All Clear, manage employees and stores, create and remove user logins, reset access codes, read the activity log.
- **Users** (JP and others you create): sign in and fill in the schedule only, in JP Format or Back Office Format. They do not see Upload, Export, All Clear, Copy, Employees or Settings, and the server refuses those actions.
- **Activity log** (Settings tab, admin only): every login, logout, schedule change (employee, date, old and new value), upload, All Clear, employee change, user change and export, with the username and the time. The log is also added to the Excel export as the "Activity log" sheet.

## Setup (once, before the first deploy)
In Netlify: Project configuration > Environment variables, add:
- `ADMIN_ACCESS_CODE` = your access code (required, at least 8 characters recommended)
- `ADMIN_USERNAME` = your username (optional, default is `admin`)

Then deploy and sign in with those. Open Settings > Add user to create each user's username and access code.
Changing `ADMIN_ACCESS_CODE` later and redeploying changes the admin's code.

## Deploy
1. Put the files above in a private GitHub repository, in the folders shown.
2. Netlify: Add new project > Import a Git repository > GitHub > pick the repository. Leave the build command empty.
3. Deploy, open the site address, sign in.
Do not use drag-and-drop deploys. The backend needs its dependency installed.

## Notes
- Data lives in Netlify Blobs on your site. Use Export Excel for backups.
- Screens refresh about every 5 seconds.
- Users can see the schedule on screen, so hiding Export for them is a convenience rule. The upload, employee and settings restrictions are enforced by the server.
- Two people saving in the same month at the same instant is the only case where one save could be overwritten.
