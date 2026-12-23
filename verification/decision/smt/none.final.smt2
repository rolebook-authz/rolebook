; The value Core returns for "none" is the negated value of the completed "any" state, and
; returning at a stop is sound: any child (ct, cf) that is then skipped would not have changed it.
(set-logic QF_UF)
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
; Execution: what Core returns for "none". A stopped loop returns false. A loop that ran out of
; children returns unknown if it saw one, and true otherwise.
(define-fun ret_t () Bool (ite stop false (ite seen false true)))
(define-fun ret_f () Bool (ite stop true (ite seen false false)))
(assert (not (and ct cf)))
(check-sat)
(assert (not (and
  (= ret_t (not_t (fin_t stop seen) (fin_f stop seen)))
  (= ret_f (not_f (fin_t stop seen) (fin_f stop seen)))
  (=> stop (= (none_t (fin_t stop seen) (fin_f stop seen) ct cf) ret_t))
  (=> stop (= (none_f (fin_t stop seen) (fin_f stop seen) ct cf) ret_f)))))
(check-sat)
