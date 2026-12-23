; Every table maps valid values to a valid value: no cell has both bits set.
(set-logic QF_UF)
; Specification: the cells of the "all" table that are T, then those that are F.
(define-fun all_t ((at Bool) (af Bool) (bt Bool) (bf Bool)) Bool (and at bt))
(define-fun all_f ((at Bool) (af Bool) (bt Bool) (bf Bool)) Bool
  (or (and af bf) (and af (not bt) (not bf)) (and af bt)
      (and (not at) (not af) bf) (and at bf)))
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
(declare-const at Bool)
(declare-const af Bool)
(declare-const bt Bool)
(declare-const bf Bool)
(assert (not (and at af)))
(assert (not (and bt bf)))
(check-sat)
(assert (not (and
  (not (and (all_t at af bt bf) (all_f at af bt bf)))
  (not (and (any_t at af bt bf) (any_f at af bt bf)))
  (not (and (none_t at af bt bf) (none_f at af bt bf)))
  (not (and (not_t at af) (not_f at af))))))
(check-sat)
