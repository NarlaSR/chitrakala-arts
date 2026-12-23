// Gives every body cell its column name, so a narrow screen can stack a row and still say what each value is.
export default function labelCells(table) {
  if (!table) return;
  const heads = Array.from(table.querySelectorAll('thead th'), (th) => th.textContent.trim());
  table.querySelectorAll('tbody tr, tfoot tr').forEach((row) => {
    // A totals row sits under the same columns but holds totals: its first cell is its own name, and nothing in it is "per set".
    const total = row.parentElement.tagName === 'TFOOT' || row.classList.contains('sinv-total-row');
    let column = 0;
    Array.from(row.children).forEach((cell) => {
      const blank = !cell.textContent.trim() && !cell.firstElementChild; // nothing to name
      const head = heads[column] || '';
      cell.setAttribute('data-label', blank || (total && column === 0) ? '' : total ? head.replace(/ per set$/, '') : head);
      column += cell.colSpan || 1;
    });
  });
}
