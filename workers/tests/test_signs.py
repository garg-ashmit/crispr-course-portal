from content_workers.signs import OFF_TOPIC, book_signs, topic_share

TOPICS = """Process scheduling, deadlock avoidance, semaphores, paging, segmentation, virtual memory, thrashing, inode, directory, mutual exclusion,
 monitors, dispatcher, preemptive, multiprogramming, swapping, fragmentation, interrupt, kernel, threads, synchronization, banker, starvation"""


def test_books_say_so_on_their_first_pages():
    book = "Operating System Concepts\nJohn Wiley & Sons\nAll rights reserved.\nISBN 978-0-470-12872-5\n" + "text " * 500
    assert book_signs(book, 900) == ["isbn", "rights", "publisher", "long"]
    assert book_signs("Downloaded from www.pdfdrive.com " + "text " * 500, 40) == ["site"]
    assert book_signs("words " * 500, 320) == ["long"]


def test_notes_that_only_name_a_book_are_no_book():
    assert book_signs("Unit 2 notes\nReferences: Silberschatz, Wiley, 9th ed.; Tanenbaum, Pearson\n" + "text " * 500, 30) == []
    assert book_signs("notes " * 500, 160) == []


def test_topics_compare_with_the_syllabus():
    notes = "Paging divides virtual memory into frames. Thrashing means the kernel is swapping. Deadlock and starvation of threads. " * 20
    assert topic_share(notes, TOPICS) > 0.3
    assert topic_share("Fourier transform convolution sampling filters spectrum impulse response " * 40, TOPICS) < OFF_TOPIC
    assert topic_share("paging", TOPICS) is None and topic_share(notes, "short") is None
