; The value Core returns for "any" is the value of the loop state, and returning at a stop is
; sound: any child (ct, cf) that is then skipped would not have changed the folded value.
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
; Execution: what Core returns for "any". A stopped loop returns true. A loop that ran out of
; children returns unknown if it saw one, and false otherwise.
(define-fun ret_t () Bool (ite stop true (ite seen false false)))
(define-fun ret_f () Bool (ite stop false (ite seen false true)))
(assert (not (and ct cf)))
(check-sat)
(assert (not (and
  (= ret_t (fin_t stop seen))
  (= ret_f (fin_f stop seen))
  (=> stop (= (any_t ret_t ret_f ct cf) ret_t))
  (=> stop (= (any_f ret_t ret_f ct cf) ret_f)))))
(check-sat)
