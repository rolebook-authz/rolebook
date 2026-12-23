; Reading one more child gives the "none" cell of the folded "any" value and the child, which is
; also the negated "any" cell. The folded "any" value itself moves as any.step proves.
; The four starting states include the one with both bits set.
(set-logic QF_UF)
; Specification: the cells of the "any" table that are T, then those that are F.
(define-fun any_t ((at Bool) (af Bool) (bt Bool) (bf Bool)) Bool
  (or (and af bt) (and (not at) (not af) bt) (and at bf)
      (and at (not bt) (not bf)) (and at bt)))
(define-fun any_f ((at Bool) (af Bool) (bt Bool) (bf Bool)) Bool (and af bf))
; Specification: the cells of the "none" table that are T, then those that are F.
(define-fun none_t ((at Bool) (af Bool) (bt Bool) (bf Bool)) Bool (and af bf))
(define-fun none_f ((at Bool) (af Bool) (bt Bool) (bf Bool)) Bool
  (or (and af bt) (and (not at) (not af) bt) (and at bf)
      (and at (not bt) (not bf)) (and at bt)))
; Specification: the cell of the "not" table that is T, then the one that is F.
(define-fun not_t ((at Bool) (af Bool)) Bool af)
(define-fun not_f ((at Bool) (af Bool)) Bool at)
(declare-const stop Bool)
(declare-const seen Bool)
(declare-const ct Bool)
(declare-const cf Bool)
; Execution: the value the "any" loop state stands for.
(define-fun fin_t ((s Bool) (u Bool)) Bool s)
(define-fun fin_f ((s Bool) (u Bool)) Bool (and (not s) (not u)))
; Execution: "none" keeps the "any" state and swaps the two result bits.
(define-fun none_fin_t ((s Bool) (u Bool)) Bool (fin_f s u))
(define-fun none_fin_f ((s Bool) (u Bool)) Bool (fin_t s u))
; Execution: one loop iteration. A stopped loop reads no further child.
(define-fun stop2 () Bool (or stop ct))
(define-fun seen2 () Bool (or seen (and (not stop) (not cf) (not ct))))
(assert (not (and ct cf)))
(check-sat)
(assert (not (and
  (= (none_fin_t stop2 seen2) (none_t (fin_t stop seen) (fin_f stop seen) ct cf))
  (= (none_fin_f stop2 seen2) (none_f (fin_t stop seen) (fin_f stop seen) ct cf))
  (= (none_fin_t stop2 seen2)
     (not_t (any_t (fin_t stop seen) (fin_f stop seen) ct cf)
            (any_f (fin_t stop seen) (fin_f stop seen) ct cf)))
  (= (none_fin_f stop2 seen2)
     (not_f (any_t (fin_t stop seen) (fin_f stop seen) ct cf)
            (any_f (fin_t stop seen) (fin_f stop seen) ct cf))))))
(check-sat)
