# Admin Operations Handbook — shipment invoices and landed cost (ARCH-INV-11)

For the administrator. This covers the **Invoices and Landed Cost** card at the bottom of a shipment page.

**Status: not yet deployed.** The feature works only after the application is released and its database migration has been applied, each with the owner's approval. Until then the card is absent (old release) or says *"Invoicing is not set up on this database yet. Shipments and inventory work as usual."*

## 1. What the card does and does not do

* It records the supplier's commercial invoice, the money actually paid for a shipment, and what each saleable artwork cost to land.
* It **never** changes a shipment, a physical inventory unit, a movement, an order or a website price.
* It works on new shipments and on finished (CLOSED) ones. A closed shipment stays locked; nothing needs to be reopened.
* It is internal. Customers never see supplier costs.
* It is not an accounting, payment or tax system, and a new invoice does **not** amend any customs filing already made.

Open it from **Shipments → (the shipment) → Invoices and Landed Cost**. The three boxes at the top show the current invoice total, whether the costs reconcile, and the landed cost. **Points to check** lists anything missing or inconsistent. Nothing on that list is fixed automatically.

## 2. Words used

| Word | Meaning |
|---|---|
| Saleable artwork / set | What one customer buys. A four-panel set is **one**. |
| Physical pieces | The separate items inside it (four, in that example). |
| Purchase cost per set | What was agreed with the supplier for one saleable artwork or set. **Not** the website price. |
| Landed cost | Purchase cost plus the share of freight, packaging, insurance, customs, brokerage and other costs. |

Cartons are not tracked. Pieces never become inventory units.

## 3. Record the contents (sections 1 and 2)

1. Open **1. Shipment and artwork contents** and check the artworks and quantities.
2. Open **2. Physical pieces and saleable sets**.
3. In **Shipment cost settings** choose the currency of the supplier's prices. If the documents state a piece count (waybill, packing list), enter it and where it comes from.
4. For each line enter:
   * **Physical pieces per artwork / set** (enter 1 for a single piece);
   * **Purchase cost per artwork / set**;
   * optionally the **total packed weight of the line** (needed only to allocate by weight) and packing notes;
   * any **incomplete or damaged sets** and missing pieces, with a description.
5. Press **Save line** on each line.

If the pieces add up to a different number from the documents, the card says so. Check the packing list; do not change a count just to make the numbers match.

## 4. Record what was paid (section 4)

Record each payment once, in the currency actually paid.

* **Payment to supplier for artworks** is a control total. It is compared with the line purchase costs and is not added a second time.
* For freight, packaging, insurance, customs duty, brokerage and other costs answer **"Is it already inside the supplier's price?"**
  * *Paid separately* — added to landed cost.
  * *Already included in the supplier price* — recorded, not added.
  * *Not confirmed yet* — recorded, not counted; the summary stays incomplete until you decide.
* Enter the **exchange rate (INR for 1 USD)** used, if you want the USD view. Leave it blank if you do not know it.
* **Attach file** stores a receipt (PDF, PNG or JPEG, up to 10 MB).
* A wrong entry is **Edited**, or **Voided** with a reason. It is never deleted.
* The same type, amount, currency and reference entered twice is questioned. Confirm only if it really was paid twice.

## 5. Allocate (section 5)

Only expenses marked *Paid separately* are shared over the artworks.

| Method | Shares in proportion to | Needs |
|---|---|---|
| By physical pieces | sets × pieces per set | pieces on every line it applies to |
| By packed weight | line weight | a weight on every line it applies to |
| By saleable artworks / sets | number of sets | nothing extra |
| By purchase value | sets × purchase cost | a purchase cost on every line it applies to |
| Enter amounts by hand | what you type | amounts not above the expense |

1. Choose the expense and the method. Different expenses may use different methods.
2. Untick a line that the expense does not apply to. A **fixed amount** on a line is kept and the rest is shared over the others.
3. Press **Preview allocation**. Nothing is saved yet. The amounts add up to the expense exactly, to the last paisa or cent.
4. Press **Save this allocation**.

**To correct an allocation:** choose the same expense, change the method or amounts, preview, give a **reason**, save. **Show earlier allocations** lists every previous version.

If a quantity, piece count, weight or expense amount changes later, the allocation shows **Out of date: allocate again**.

## 6. Read the landed cost (section 6)

Cost per saleable artwork or set, per line and for the shipment, in the original currencies, with a USD column where rates were entered. When an amount does not divide evenly over several sets the exact split is shown. **Reconciled** means the figures are complete and consistent; **Incomplete** lists what is missing. These figures do not change website prices.

## 7. Generate, check and issue the invoice (section 3)

1. Choose the currency (INR by default) and press **Generate Commercial Invoice**. The draft is filled from the shipment: reference, carrier, tracking number, dates, origin, destination, artworks, SKUs, sizes and quantities, plus the purchase costs you recorded if the currency matches.
2. Fill in or correct: invoice number, actual issue date, the parties, payment terms, lines, charges, notes and signature. Corrections here change the invoice only, never the shipment.
3. Keep the parties apart: **supplier / exporter**, **buyer / bill to**, **ship to** (who actually receives it), **consignee** (only if different) and **importer of record** (only if you know it).
4. **How items are printed:** one row per line, or one summary row.
5. A line whose pieces are not recorded is marked **Details still unresolved**. You can save such a draft but not issue it.
6. **Save draft**, then **Preview PDF**. A draft PDF is watermarked *DRAFT — NOT ISSUED*.
7. **Issue invoice…**, tick each point you have checked, **Issue now**.

The PDF prints English letters and common punctuation only. Write amounts as **INR**, not the rupee sign.

**Business details used for new invoices** (same section) stores addresses, tax identifiers, default recipient, payment terms and signatory so they do not need retyping. Only the two business names are built in; nothing else is filled in until you enter it.

## 8. Correct, replace or cancel an issued invoice

An issued invoice can never be edited.

* **Create revised invoice** — choose *Internal accounting correction* or *Amendment approved by the supplier* (needs the supplier's approval reference), give a reason, edit and issue. The original and its PDF stay, marked *Replaced by a revision*.
* **Void** — give a reason. The record and PDF stay; the number is never used again.
* A second, separate invoice for the same shipment is possible only with a written reason.

## 9. Download and look back (section 7)

**7. Invoice history and documents** lists every version with its reason. **Download** returns the exact file that was issued; the name of a replaced or void one ends in `_SUPERSEDED` or `_VOID`. **Show activity history** shows who did what and when.

## 10. A shipment that already arrived

1. Open the closed shipment. Do not create a new shipment or reopen anything.
2. If you already have the supplier's invoice, use **Attach an existing external invoice**. The file is stored as it is. (An attached file cannot be revised: void it and attach the correct one.)
3. To produce one here: record only what the documents prove. Enter the real carrier tracking number and date **on the invoice** if the shipment record does not hold them.
4. Leave unknown pieces, costs, rates and "included or separate" answers blank or *Not confirmed*. Do not estimate or divide a total evenly just to complete the screen.
5. Where the grouping is not settled, keep the draft with its unresolved lines until you have checked the packing list.

## 11. Messages

| Message | What to do |
|---|---|
| *This record was changed since you opened it…* | Reload, check the current values, then enter your change again. |
| *This shipment already has a draft or issued invoice…* | Open or revise it. Create another only for a genuinely separate invoice, with a reason. |
| *This invoice number already belongs to another invoice…* | Numbers are never reused. Use the supplier's correct number. |
| *The shipment details changed since the preview…* | Preview the allocation again. |
| *These characters cannot be printed on the PDF…* | Replace them (for example write INR instead of the rupee sign). |

## 12. Limits

One administrator role. No HS code or country-of-origin fields. Wide tables scroll sideways on a phone. Some phone browsers download the PDF preview instead of showing it.
