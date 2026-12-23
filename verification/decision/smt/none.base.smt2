; A "none" loop that has read no child stands for the negated "any" identity, which is T.
; With that identity on the left, the "none" table negates its other operand.
(set-logic QF_UF)
; Specification: the cells of the "none" table that are T, then those that are F.
(define-fun none_t ((at Bool) (af Bool) (bt Bool) (bf Bool)) Bool (and af bf))
(define-fun none_f ((at Bool) (af Bool) (bt Bool) (bf Bool)) Bool
  (or (and af bt) (and (not at) (not af) bt) (and at bf)
      (and at (not bt) (not bf)) (and at bt)))
; Specification: the cell of the "not" table that is T, then the one that is F.
(define-fun not_t ((at Bool) (af Bool)) Bool af)
(define-fun not_f ((at Bool) (af Bool)) Bool at)
; Execution: the value the "any" loop state stands for.
(define-fun fin_t ((s Bool) (u Bool)) Bool s)
(define-fun fin_f ((s Bool) (u Bool)) Bool (and (not s) (not u)))
; Execution: "none" keeps the "any" state and swaps the two result bits.
(define-fun none_fin_t ((s Bool) (u Bool)) Bool (fin_f s u))
(define-fun none_fin_f ((s Bool) (u Bool)) Bool (fin_t s u))
(declare-const stop Bool)
(declare-const seen Bool)
(declare-const ct Bool)
(declare-const cf Bool)
; The state before the first child.
(assert (not stop))
(assert (not seen))
(assert (not (and ct cf)))
(check-sat)
(assert (not (and
  (not (fin_t stop seen))
  (fin_f stop seen)
  (= (none_fin_t stop seen) (not_t false true))
  (= (none_fin_f stop seen) (not_f false true))
  (= (none_t false true ct cf) (not_t ct cf))
  (= (none_f false true ct cf) (not_f ct cf)))))
(check-sat)
