; An "all" loop that has read no child stands for T, and T is the identity of the table.
(set-logic QF_UF)
; Specification: the cells of the "all" table that are T, then those that are F.
(define-fun all_t ((at Bool) (af Bool) (bt Bool) (bf Bool)) Bool (and at bt))
(define-fun all_f ((at Bool) (af Bool) (bt Bool) (bf Bool)) Bool
  (or (and af bf) (and af (not bt) (not bf)) (and af bt)
      (and (not at) (not af) bf) (and at bf)))
; Execution: the value the "all" loop state stands for.
(define-fun fin_t ((s Bool) (u Bool)) Bool (and (not s) (not u)))
(define-fun fin_f ((s Bool) (u Bool)) Bool s)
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
  (fin_t stop seen)
  (not (fin_f stop seen))
  (= (all_t true false ct cf) ct)
  (= (all_f true false ct cf) cf)
  (= (all_t ct cf true false) ct)
  (= (all_f ct cf true false) cf))))
(check-sat)
