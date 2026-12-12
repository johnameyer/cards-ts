import { expect } from 'chai';
import { reconstruct } from '../src/browser-index.js';

describe('reconstruct', () => {
    it('should keep null and undefined distinct', () => {
        expect(reconstruct(null)).to.equal(null);
        expect(reconstruct(undefined)).to.equal(undefined);
    });

    it('should keep null values nested in arrays and objects', () => {
        expect(reconstruct([ 1, null, 3 ])).to.deep.equal([ 1, null, 3 ]);
        expect(reconstruct({ held: null, count: 2 })).to.deep.equal({ held: null, count: 2 });
    });
});
