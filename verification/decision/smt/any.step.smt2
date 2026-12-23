; Reading one more child moves the "any" loop state exactly as the table moves the folded value.
; The four starting states include the one with both bits set.
(set-logic QF_UF)
; Specification: the cells of the "any" table that are T, then those that are F.
(define-fun any_t ((at Bool) (af Bool) (bt Bool) (bf Bool)) Bool
  (or (and af bt) (and (not at) (not af) bt) (and at bf)
      (and at (not bt) (not bf)) (and at bt)))
(define-fun any_f ((at Bool) (af Bool) (bt Bool) (bf Bool)) Bool (and af bf))
(declare-const stop Bool)
(declare-const seen Bool)
(declare-const ct Bool)
(declare-const cf Bool)
; Execution: the value the "any" loop state stands for.
(define-fun fin_t ((s Bool) (u Bool)) Bool s)
(define-fun fin_f ((s Bool) (u Bool)) Bool (and (not s) (not u)))
; Execution: one loop iteration. A stopped loop reads no further child.
(define-fun stop2 () Bool (or stop ct))
(define-fun seen2 () Bool (or seen (and (not stop) (not cf) (not ct))))
(assert (not (and ct cf)))
(check-sat)
(assert (not (and
  (= (fin_t stop2 seen2) (any_t (fin_t stop seen) (fin_f stop seen) ct cf))
  (= (fin_f stop2 seen2) (any_f (fin_t stop seen) (fin_f stop seen) ct cf)))))
(check-sat)
