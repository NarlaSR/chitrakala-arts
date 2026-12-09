# Admin Operations Handbook — shipment invoices and landed cost (ARCH-INV-11)

For the administrator. This covers the **Invoices and Landed Cost** card at the bottom of a shipment page.

**Status: not yet released to production.** This text describes the corrected version of 2026-12-08, which is on a local branch and not yet on staging either. The feature works only after the application is released and its database migrations have been applied, each with the owner's approval. Until then the card is absent (old release) or says *"Invoicing is not set up on this database yet. Shipments and inventory work as usual."*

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
| Shipping packages | Parcels or cartons on the waybill. One parcel can hold several artworks. |
| Declared merchandise quantity | The quantity written in the shipment or customs documents (for example the courier's proforma invoice). |
| Landed cost | Purchase cost plus the share of freight, packaging, insurance, customs, brokerage and other costs. |

Saleable sets, physical pieces, declared quantity and shipping packages are four different numbers. The card never copies one into another, and pieces never become inventory units.

## 3. Record the contents (sections 1 and 2)

1. Open **1. Shipment and artwork contents** and check the artworks and quantities.
2. Open **2. Physical pieces and saleable sets**.
3. In **Shipment costs and documents** choose the currency of the supplier's prices, and enter what the documents say: **shipping packages**, **gross shipment weight**, and the **merchandise quantity declared** with the document it comes from.
4. For each line enter:
   * **Physical pieces per artwork / set** (enter 1 for a single piece);
   * **Purchase cost per artwork / set**;
   * optionally the **total packed weight of the line** (needed only to allocate by weight) and packing notes;
   * any **incomplete or damaged sets** and missing pieces, with a description.
5. Press **Save line** on each line.
6. When every line is checked against the packing list, tick **I have checked the pieces of every line, and anything missing or damaged, against the packing list** and **Save settings**. The card records who confirmed it and when. If a quantity, piece count, incomplete set or missing piece changes afterwards, the confirmation lapses and has to be given again.

**Sets are "not verified" until that confirmation is given.** A blank piece count never means complete. The card shows verified complete sets, incomplete or damaged sets and unverified sets separately.

For every incomplete or damaged set, record at least one missing or damaged piece and describe the condition. A unit marked **Damaged** in physical inventory must also be recorded on its packing line.

**Unsaved typing:** each form is saved on its own. Saving one does not discard what you typed in another; an unsaved form says **Unsaved changes**. Leaving the page, reloading or logging out asks first.

If the declared quantity differs from the verified pieces, the card shows a **documentation exception**. That is a question about the documents, not missing stock. Check the packing list, write what you find in **Explanation of any quantity difference**, and do not change a count just to make the numbers match.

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
* An expense that is already allocated: changing its amount, currency, type or "included or separate" asks for a reason and withdraws its allocation (kept in the history). Allocate the corrected expense again afterwards. Changing the payer, date, reference or description keeps the allocation.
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

**To correct an allocation:** choose the same expense, change the method or amounts, preview, give a **reason**, save. **Show earlier allocations** lists every previous version. A withdrawn allocation shows its version, amount, who withdrew it, when and why; if no reason was recorded it says so.

If a quantity, piece count, weight or expense amount changes later, the allocation shows **Out of date: allocate again**.

## 6. Read the landed cost (section 6)

Cost per saleable artwork or set, per line and for the shipment, in the original currencies, with a USD column where rates were entered. When an amount does not divide evenly over several sets the exact split is shown. These figures do not change website prices.

Three separate checks are shown: **Costs** (every payment counted once and fully allocated), **Quantities** (pieces verified, and equal to any declared quantity, otherwise a documentation exception) and **Sets** (*All sets verified complete*, *Incomplete or damaged sets*, or *Sets not verified*). The shipment is **Reconciled** only when all three are. A line with an incomplete set shows no cost per set; its line total is the money actually spent.

## 7. Generate, check and issue the invoice (section 3)

1. Choose the currency (INR by default) and press **Generate Commercial Invoice**. The draft is filled from the shipment: reference, carrier, tracking number, dates, origin, destination, artworks, SKUs, sizes and quantities, plus the purchase costs you recorded if the currency matches.
2. Fill in or correct: invoice number, actual issue date, the parties, payment terms, lines, charges, notes and signature. Corrections here change the invoice only, never the shipment.
3. Choose **Who stands behind this invoice**:
   * **Buyer-prepared record** (the default) — our own record of the supplier's invoice. The PDF says so in its title and states that it is not issued or authorized by the supplier and is not a customs document.
   * **Issued with the supplier's authorization** — only when the supplier has authorized it. Enter their reference (for example their signed invoice number or approval e-mail).
   Choose **Intended use**: *Internal record*, or *Customs documentation*, which requires the supplier's authorization.
4. **Shipping and customs details:** shipping packages and gross weight come from the shipment's recorded values; enter the **delivery terms (Incoterms)** and, per line, the **HS / HTS code** and **country of origin** exactly as the supplier or customs broker gives them. Never guess an HS code from the type of artwork. Missing details are only pointed out on an internal record, but block an invoice for customs use. For customs use the country of origin must be a country: its English name (for example *India*) or its two-letter ISO code.
5. Keep the parties apart: **supplier / exporter**, **buyer / bill to**, **ship to** (who actually receives it), **consignee** (only if different) and **importer of record** (only if you know it).
6. **How items are printed:** one row per line, or one summary row.
7. A line whose pieces are not recorded is marked **Details still unresolved**. You can save such a draft but not issue it.
8. **Save draft**, then **Preview PDF**. A draft PDF is watermarked *DRAFT — NOT ISSUED*.
9. **Issue invoice…**: check who stands behind it, its use and its total, tick each point you have checked, **Issue now**. If anything changed since you checked it, issuing is refused: reload and check again.

**What the goods records allow:**

| Situation | Customs documentation | Internal record |
|---|---|---|
| Pieces not verified, or not stated on a line | Blocked | Warning to confirm |
| Incomplete, missing or damaged pieces recorded (the record counts missing and damaged pieces together) | Blocked | Warning to confirm |
| Incomplete or damaged sets not fully described | Blocked | Warning to confirm |
| Inventory shows damage after arrival and you have not confirmed the packing record again | Blocked | Warning to confirm |
| Invoice lines differ from the shipment (an item that is not on the shipment, a missing item, another quantity) | Blocked | Warning to confirm |
| Declared quantity differs, with no explanation | Blocked | Warning to confirm |
| Another customs invoice already exists for the shipment (also a voided or replaced one) | Blocked | Not applicable |

**Customs invoice and the shipment:** a customs invoice must list exactly the verified items and quantities of the shipment, and there is one customs invoice (with its revisions) per shipment. A pre-departure invoice is allowed once the contents are verified. While a customs invoice is issued, the shipment's items, piece counts and condition records are locked (items cannot be added or removed; the line fields cannot be changed; costs, weights and notes still can). To change them, void the customs invoice first and correct it by a revision. The message names the invoice.

**Missing and damaged pieces:** the packing record counts them together, so it cannot show which pieces were shipped. Until it can, a customs invoice is not possible while any piece is recorded as missing or damaged. An internal record keeps the goods on the invoice with the condition stated under **Condition of goods**, never calls them complete sets, and needs your confirmation. What you confirmed is kept in the activity history.

**Damage after arrival:** the condition of an artwork in inventory now is not the condition when it was shipped. Only damage recorded after the unit arrived and before it was made available is flagged, and it must be checked against the packing record and confirmed again. Damage recorded later in storage is shown for information and does not change the shipment's condition.

**Labels on the PDF:** every document that is not a customs invoice carries *INTERNAL RECORD — NOT FOR CUSTOMS USE* in its body and at the foot of every page. A document that covers only part of the shipment also carries *PARTIAL RECORD — DOES NOT COVER THE COMPLETE SHIPMENT* with the lines and artworks/sets covered out of the shipment's total.

**Currency:** the currency of a draft can be changed only while it holds no amounts. Amounts are never converted or relabelled; clear them, or create the invoice in the other currency.

**Languages on the PDF:** Latin, Greek and Cyrillic letters, Devanagari (Hindi) and the rupee sign are printed as typed. Other scripts (for example Telugu, Tamil, Bengali, Arabic, Chinese) and emoji cannot be printed: issuing is blocked and the message names the field and character. A draft preview shows such a character as its code, for example [U+0C15].

**Business details used for new invoices** (same section) stores addresses, tax identifiers, default recipient, payment terms and signatory so they do not need retyping. Only the two business names are built in; nothing else is filled in until you enter it.

## 8. Correct, replace or cancel an issued invoice

An issued invoice can never be edited.

* **Create revised invoice** — choose *Internal accounting correction* or *Amendment approved by the supplier* (needs the supplier's approval reference), give a reason, edit and issue. The original and its PDF stay, marked *Replaced by a revision*.
* **Void** — give a reason. The record and PDF stay; the number is never used for another invoice. A draft that was never issued can be voided whatever its details.
* Voiding a revision does **not** bring back the version it replaced. The invoice then has no valid version, and it is listed under **Voided invoices with no valid version**. To correct it, use **Create revised invoice** there: the correction keeps the same number with the next revision number.
* A revision always keeps the invoice's number.
* A second, separate invoice for the same shipment is possible only with a written reason, and only as an internal record: a shipment has one customs invoice, with its revisions, even after it was voided.

## 9. Download and look back (section 7)

**7. Invoice history and documents** lists every version with its reason. **Download** returns the exact file that was issued; the name of a replaced or void one ends in `_SUPERSEDED` or `_VOID`. **Show activity history** shows who did what and when.

## 10. A shipment that already arrived

1. Open the closed shipment. Do not create a new shipment or reopen anything.
2. If you already have the supplier's invoice, use **Attach an existing external invoice** and say who issued it. The file is stored as it is. (An attached file cannot be revised: void it and attach the correct one.)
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
| *The invoice total or currency differs from what you reviewed…* | Reload, check the draft, preview again, then issue. |
| *This expense is allocated to the artworks. Changing its …* | Give the reason for the correction; allocate the expense again afterwards. |
| *The amounts on this draft are in …* | Clear every amount before changing the currency, or start a draft in the other currency. |
| *A revision keeps the invoice number …* | The number cannot change. Void the invoice and create a new one if a different number is really needed. |
| *These characters cannot be printed on the PDF…* | Rewrite the named field in a supported language. |
| *Country of origin is not a recognised country…* | Enter the country's English name or two-letter code. |
| *Sets not verified…* / *…not fully described…* | Complete section 2 and confirm the check again. |
| *The piece, damage or set records differ from what you reviewed…* | Reload, read the warnings again, preview, then issue. |
| *This draft cannot be voided yet: a database update…* | The database migration for draft voiding is not applied yet. Follow the message, then void. |
| *The packing record counts missing and damaged pieces together…* | A customs invoice is not possible. Issue an internal record, or wait for the record to be able to show which pieces were shipped. |
| *This shipment already has a customs invoice…* | Revise that invoice. A shipment has one customs invoice. |
| *Invoice line N is not on the shipment…* / *…must list exactly the shipment's verified items…* | Correct the invoice lines to the shipment's items and quantities. |
| *This shipment has an issued customs invoice (number …). To change the shipment, void that customs invoice first…* | Void that customs invoice first, then correct the contents and revise the invoice. |
| *There are unsaved changes in Invoices and Landed Cost…* | Stay and save, or leave and discard them. |

## 12. Limits

One administrator role. Wide tables scroll sideways on a phone. Some phone browsers download the PDF preview instead of showing it.
