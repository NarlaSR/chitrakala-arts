// ARCH-POS-14: the column names a stacked (phone-width) row prints beside its values.
import labelCells from '../utils/cellLabels';

const table = (body) => {
  const el = document.createElement('table');
  el.innerHTML = `<thead><tr><th>Artwork</th><th>Sets</th><th>Purchase per set</th><th>Landed per set</th><th>Line total</th></tr></thead><tbody>${body}</tbody>`;
  labelCells(el);
  return Array.from(el.querySelectorAll('tbody td'), (td) => td.getAttribute('data-label'));
};

test('a line names each value by its column, and names nothing beside an empty cell', () => {
  expect(table('<tr><td>Work</td><td>4</td><td>USD 10.00</td><td></td><td><button>Edit</button></td></tr>'))
    .toEqual(['Artwork', 'Sets', 'Purchase per set', '', 'Line total']);
});

test('a totals row does not call a total "per set", and its own name is not given a column name', () => {
  expect(table('<tr class="sinv-total-row"><td colspan="2">Shipment total</td><td>USD 110.00</td><td></td><td>USD 110.00</td></tr>'))
    .toEqual(['', 'Purchase', '', 'Line total']);
});
