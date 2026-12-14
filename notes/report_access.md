# Who can open a report

A **task** controls who can open a report and read its data. Being logged in is not enough, and
neither is `read Basic`. Without a matching task the server answers `403`, for a person and for
another system alike.

The rule is in `ihris-backend/modules/reportAccess.js`. These addresses use it:

| Address | What it gives |
|---|---|
| `/config/report/es/<report ID>` | the report page: its columns and filters |
| `/es/...` | the report's data, filters and exports, from Elasticsearch |
| `/fhir2sql/...` | the same from SQL, on sites where `fhir:flattener` is `fhir2sql` |

## The two tasks that open a report

Any **one** of these is enough. Both have the permission `special`.

| | Resource | Instance | Use it when |
|---|---|---|---|
| 1. Menu task | `navigation` | the names that lead to the menu entry, such as `reports.staff` | people open the report from the menu |
| 2. Report task | `special` | the report ID, such as `ihris-es-report-staff` | the report is not in the user's menu: a form uses it, or another system reads it |

* **Menu task:** the task that shows the report in the menu also opens its data. The server finds the
  menu entry by its address, `/report/<report ID>`, so the menu can have any name and any depth.
* **Report task:** it opens the data only. It does not add anything to the menu.
* The report ID is the ID of its `Basic` resource (iHRISRelationship), not the name of its index.
* Always fill in the instance. `special` on `special` or on `navigation` **without** an instance
  opens every report (for `navigation`, every report that is in a menu).
* Administrators (`*` on `*`) can open every report.
* Refreshing reports (`/es/cache`) and seeing when they were last refreshed need the task for the
  "Manage report" page: its menu task, or `special` on `special` with the instance `manage-report`.

Example of a report task:

```
Instance:      ihris-task-report-staff
InstanceOf:    IhrisTask
Usage:         #example
Title:         "Staff Report"
* code = IhrisResourceCodeSystem#task
* extension[name].valueString = "Staff Report"
* extension[attributes][0].extension[permission].valueCode = IhrisTaskPermissionCodeSystem#special
* extension[attributes][0].extension[resource].valueCode = IhrisTaskResourceCodeSystem#special
* extension[attributes][0].extension[instance].valueId = "ihris-es-report-staff"
```

Load the task on the FHIR server, then add it to a role. People must log in again to get it.

## Another system that reads a report (system to system)

There is no separate key or open address for other systems. A system uses an iHRIS account of its
own, and that account needs a task like everyone else. This works when `app:idp` is `ihris`.

**Set it up**

1. Create a report task (number 2 above) for each report the system needs.
2. Create a role that holds only those tasks. Do not reuse a staff or administrator role.
3. Create a user for the system, with a long random password and only that role. Use one user per
   system, so that each can be limited or closed on its own.
4. Set `auth:secret` (long, random, different on every site) and `auth:tokenDuration` in the site's
   configuration. Write the duration with its unit, such as `"1h"` or `"90m"`. A number in quotes
   without a unit is read as milliseconds: `"5400"` gives a token that lasts 5 seconds.

**Use it**

1. The system asks for a token with its e-mail and password.
2. It sends the token with every request, and asks for a new one when it expires.

```
curl -X POST https://ihris.example.org/auth/token \
  -H 'Content-Type: application/json' \
  -d '{"email": "payroll@example.org", "password": "..."}'
# {"access_token": "..."}

curl -X POST https://ihris.example.org/es/staff/_search \
  -H 'Authorization: Bearer <access_token>' \
  -H 'Content-Type: application/json' \
  -d '{"size": 100, "query": {"match_all": {}}}'
```

In `/es/staff/_search`, `staff` is the name of the report's index. The task still names the report ID.

**What to know**

* **Tokens keep old permissions.** The token holds the permissions the user had when it was made. A
  new task works only with a new token, and a task that was removed keeps working until the token
  expires. There is no way to cancel a single token. This is why `auth:tokenDuration` must be short.
* **Own area.** Some reports show people only their own area (`locationBasedConstraint`). A user
  **without** a location is not limited and gets every area. Give the system's user a location if it
  must see one area only.
* **Queries.** The server accepts `query`, `aggs`, `sort`, `size` and `from`. It refuses scripts and
  reading other indexes.
* **Do not give another system the Elasticsearch or database password.** It would go around the tasks
  and could read everything.
* A site can refuse tokens in its own code. Check that first when a correct token does not work.

## When a report answers 403

Look in the iHRIS log. It names the tasks that would open the report, for example:

```
/report/ihris-es-report-staff refused for Person/123. It needs the task navigation "reports.staff" or special "ihris-es-report-staff".
```

"no report is defined for it" means that the index in the address belongs to no report.

## For developers

* Every new address that gives report data must use `reportAccess`.
* Do not go back to checking only for a login, or `read Basic`. Ordinary staff have `read Basic` for
  other pages, so every report would be open to them.
