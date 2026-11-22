# Owner Checklist — Artwork Inventory (one page)

*For the business owner. Plain steps; the detailed reasons are in the [Operations Playbook](ARCH-INV-10-inventory-operations-playbook.md). Admin address: your site's `/ckk-secure-admin`.*

**Two things to remember:** a **catalog artwork** (the listing on the site) is *not* the same as a **physical piece** (one real object, tracked from India to a customer). Many older artworks have a listing but **no tracked pieces** — that is normal. And **nothing changes your catalog or stock automatically** — you decide.

## 1. Prepare the artwork information
- [ ] Title, category, description, materials, a clear photo, INR price (and sizes with prices, if the artwork comes in sizes).
- [ ] Decide for each artwork: **In Stock** (one real piece you hold) or **Made to Order** (you can make another). Reproducible artworks become Made to Order; **one-of-a-kind pieces are reviewed one by one, never converted in bulk.** Before changing any artwork, check **Order Requests** for open requests on it.

## 2. Add or update the catalog artwork
- [ ] **Dashboard** → add/edit the artwork. New artworks start **hidden** — that is intentional.
- [ ] Sizes: keep each size's name and price. You can change a price or add a size safely. A size that real stock or an order already uses **cannot be deleted** — the screen will tell you.
- [ ] An artwork *without* sizes stays without sizes unless you click **+ Add Size/Price**.
- [ ] Tick **Show on website** only when you want it public. Saving never hides or shows it by itself.
- [ ] Bulk spreadsheet updates (**Inventory Sync**): always run **Preview** first, read every row, and only then **Apply**. Ask before applying anything large.

## 3. Prepare the shipment (**Shipments** → create)
- [ ] Give it a reference (e.g. SHIP-2026-001), where from / where to, expected ship date.
- [ ] Stay in **Draft** while you build the list. **Do not press "Ready to Ship" until the list is final** — after that you cannot remove items.

## 4. Record the shipment contents
- [ ] Open the shipment → **Add Artwork to Shipment** → search by title or SKU → pick the **size** (required if the artwork has sizes) → quantity.
- [ ] Check the list against your packing list and your Excel invoice: **title, size, quantity**. (SKUs may be blank for artworks not yet published.)
- [ ] When it leaves India: set **Shipped** and type the **carrier name** (required). *Tracking number and ship date cannot be typed into the screen — keep them in your invoice and your own records.*

## 5. Receive the artwork
- [ ] As it travels, move the status one step at a time: Shipped → In Transit → Customs → **Delivered**. Delivered marks every piece **Received**.

## 6. Inspect each piece
- [ ] Open the shipment; for each piece: **Mark Inspected**, or **Needs Inspection**, or **Mark Damaged** (a note is required).
- [ ] Good pieces → **Mark Available**. Only **Available** pieces can be reserved for a customer.

## 7. Make stock sellable
- [ ] When you publish an In Stock artwork that has no inspected/available piece, the screen **warns you**. Stop and check. (Overriding is done in the **Review Queue** and is your decision.)

## 8. Reservations and sales (**Order Requests**)
- [ ] New request → review → **Confirmed** → for each In Stock line choose **Reserve Inventory** (pick the piece) → **Fulfill**. Fulfilling marks the pieces **Sold**.
- [ ] Made to Order lines need no piece.
- [ ] Customer cancels → set the request **Cancelled**; reserved pieces return to Available automatically.
- [ ] After the last piece sells, the artwork **stays listed as In Stock** — change it yourself (Review Queue → **OOS**) if you want.

## 9. Check warnings and history (weekly, and after every shipment)
- [ ] **Dashboard → Inventory Availability:** red **Action required** = a public In Stock artwork with **no available piece**. Grey **Not yet tracked** = older artworks with no tracked pieces (informational).
- [ ] **Inventory Movements:** the permanent log of what happened to each piece (who, when, which order or shipment). Nothing in it can be edited or deleted.

## STOP and ask before…
Importing a spreadsheet · pressing **Ready to Ship** · using any "publish anyway" override · changing an artwork to Made to Order if customers have open requests for it · cancelling a shipment · anything that looks wrong in the numbers.
