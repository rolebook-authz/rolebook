; An "any" loop that has read no child stands for F, and F is the identity of the table.
(set-logic QF_UF)
; Specification: the cells of the "any" table that are T, then those that are F.
(define-fun any_t ((at Bool) (af Bool) (bt Bool) (bf Bool)) Bool
  (or (and af bt) (and (not at) (not af) bt) (and at bf)
      (and at (not bt) (not bf)) (and at bt)))
(define-fun any_f ((at Bool) (af Bool) (bt Bool) (bf Bool)) Bool (and af bf))
; Execution: the value the "any" loop state stands for.
(define-fun fin_t ((s Bool) (u Bool)) Bool s)
(define-fun fin_f ((s Bool) (u Bool)) Bool (and (not s) (not u)))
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
  (= (any_t false true ct cf) ct)
  (= (any_f false true ct cf) cf)
  (= (any_t ct cf false true) ct)
  (= (any_f ct cf false true) cf))))
(check-sat)
